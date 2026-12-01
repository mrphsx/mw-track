import { createHash } from 'crypto';
import { Injectable, Logger } from '@nestjs/common';
import { TrackingEvent, TrackingPixel } from '@prisma/client';
import { PixelProvider, PixelSendResult } from './providers/pixel.provider.interface';

// Snapchat Conversions API v3 (подготовка к запуску Snapchat Ads, 2026-11-26). Сверено с
// developers.snap.com/api/marketing-api/Conversions-API (UsingTheAPI, Parameters, VerifySetUp):
// - POST https://tr.snapchat.com/v3/{pixel_id}/events?access_token=…, тело {"data":[…]};
// - токен выпускает админ организации (Business Details → Conversions API Tokens), он общий на
//   все пиксели организации и не истекает;
// - event_name — только из списка Snap, ЗАГЛАВНЫМИ; событий Lead/Contact у Snap нет;
// - action_source — WEB/OFFLINE/MOBILE_APP, значения chat нет, и для WEB event_source_url
//   обязателен — поэтому серверные события (подписка/диалог в Telegram) уходят как WEB с адресом
//   лендинга, с которого человек пришёл;
// - em/ph/country/external_id хешируются SHA-256, IP/UA/sc_click_id/sc_cookie1 — нет;
// - дедупликация с браузерным пикселем по event_id (= client_dedup_id пикселя), окно 48 ч.
const SNAP_EVENT_NAMES: Record<string, string> = {
  PageView: 'PAGE_VIEW',
  Lead: 'SIGN_UP',
  Subscribe: 'SUBSCRIBE',
  Purchase: 'PURCHASE',
  InitiateCheckout: 'START_CHECKOUT',
  // Аналога Contact у Snap нет — диалог уходит первым пользовательским событием. В Ads Manager
  // его можно переименовать и выбрать целью оптимизации.
  Dialogue: 'CUSTOM_EVENT_1',
  Unsubscribe: 'CUSTOM_EVENT_2',
};

// Snap принимает события не старше 7 дней (Parameters → event_time).
const MAX_EVENT_AGE_MS = 7 * 24 * 60 * 60 * 1000;

@Injectable()
export class SnapchatCapiService implements PixelProvider {
  private readonly logger = new Logger(SnapchatCapiService.name);
  private readonly baseUrl = 'https://tr.snapchat.com/v3';

  async sendEvent(event: TrackingEvent, pixel: TrackingPixel): Promise<PixelSendResult> {
    try {
      const payload = (event.payload ?? {}) as Record<string, unknown>;
      const snapEventName = SNAP_EVENT_NAMES[event.eventName];
      if (!snapEventName) {
        return { success: false, error: `Событие ${event.eventName} не поддерживается Snapchat` };
      }
      const eventTimeMs = new Date(event.eventTime).getTime();
      if (Date.now() - eventTimeMs > MAX_EVENT_AGE_MS) {
        return { success: false, error: 'Событие старше 7 дней — Snapchat его не примет' };
      }

      const userData: Record<string, unknown> = {};
      if (payload.scclid) userData.sc_click_id = String(payload.scclid);
      if (payload.scCookie) userData.sc_cookie1 = String(payload.scCookie);
      if (payload.ipAddress) userData.client_ip_address = String(payload.ipAddress);
      if (payload.userAgent) userData.client_user_agent = String(payload.userAgent);
      if (payload.email) userData.em = [sha256(String(payload.email).toLowerCase().trim())];
      if (payload.phone) userData.ph = [sha256(String(payload.phone).replace(/\D/g, ''))];
      if (payload.countryCode) userData.country = [sha256(String(payload.countryCode).toLowerCase())];
      if (event.clientId) userData.external_id = [sha256(event.clientId)];

      const eventData: Record<string, unknown> = {
        event_name: snapEventName,
        event_time: Math.floor(eventTimeMs / 1000),
        event_source_url: resolveSourceUrl(payload),
        action_source: 'WEB',
        event_id: event.eventId,
        user_data: userData,
      };

      if (event.eventName === 'Purchase' && payload.value) {
        const customData: Record<string, unknown> = {
          value: Number(payload.value),
          currency: String(payload.currency || 'USD'),
        };
        if (payload.orderId) customData.order_id = String(payload.orderId);
        eventData.custom_data = customData;
      }

      const body: Record<string, unknown> = { data: [eventData] };
      if (pixel.testEventCode) body.test_event_code = pixel.testEventCode;

      // Кнопка «Проверка ивента» (PixelsService.buildTestEvent, id = 'test') идёт на официальный
      // /events/validate: Snap проверяет событие и показывает его в тестовых событиях, но не
      // засчитывает как настоящую конверсию.
      const isTest = event.id === 'test';
      const path = isTest ? 'events/validate' : 'events';
      const pixelId = pixel.pixelId.trim();
      const url = `${this.baseUrl}/${encodeURIComponent(pixelId)}/${path}?access_token=${encodeURIComponent(pixel.accessToken.trim())}`;

      // access_token — в query, в лог и в requestPayload не попадает.
      this.logger.log(`Snapchat CAPI request${isTest ? ' (validate)' : ''} for pixel ${pixel.id} (project ${pixel.projectId}): ${JSON.stringify(body)}`);

      const response = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });
      const httpStatus = response.status;
      const resBody = (await response.json().catch(() => ({}))) as Record<string, any>;

      this.logger.log(
        `Snapchat CAPI response for pixel ${pixel.id} (project ${pixel.projectId}), event ${event.eventName}: ` +
          `HTTP ${httpStatus} ${JSON.stringify(resBody)}`,
      );

      // Успех у Snap — {"status":"VALID"}; при отказе status INVALID и причина в reason/event_logs.
      if (!response.ok || (typeof resBody?.status === 'string' && resBody.status !== 'VALID')) {
        const message = describeError(resBody) || `HTTP ${httpStatus}`;
        this.logger.error(`Snapchat CAPI error for pixel ${pixel.id} (project ${pixel.projectId}): ${message}`);
        return { success: false, error: message, requestPayload: body, responsePayload: resBody, httpStatus, testEventCode: pixel.testEventCode };
      }

      return {
        success: true,
        externalEventId: typeof resBody?.request_id === 'string' ? resBody.request_id : undefined,
        requestPayload: body,
        responsePayload: resBody,
        httpStatus,
        testEventCode: pixel.testEventCode,
      };
    } catch (error) {
      const message = (error as Error).message;
      this.logger.error(`Snapchat CAPI error for pixel ${pixel.id} (project ${pixel.projectId}): ${message}`);
      return { success: false, error: message };
    }
  }
}

// event_source_url обязателен для WEB: у браузерных событий — адрес страницы, у серверных
// (подписка/диалог/покупка через Telegram) — адрес лендинга из моста атрибуции, если он есть.
function resolveSourceUrl(payload: Record<string, unknown>): string | undefined {
  for (const key of ['pageUrl', 'landingUrl']) {
    const v = payload[key];
    if (typeof v === 'string' && /^https?:\/\//i.test(v)) return v;
  }
  return process.env.APP_URL || undefined;
}

function describeError(resBody: Record<string, any>): string {
  const parts: string[] = [];
  if (resBody?.reason) parts.push(String(resBody.reason));
  const logs = Array.isArray(resBody?.event_logs) ? resBody.event_logs : [];
  for (const log of logs) {
    const msgs = log?.errors?.error_msgs;
    if (Array.isArray(msgs)) parts.push(...msgs.map(String));
  }
  if (!parts.length && resBody?.message) parts.push(String(resBody.message));
  return parts.join(' — ');
}

function sha256(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}
