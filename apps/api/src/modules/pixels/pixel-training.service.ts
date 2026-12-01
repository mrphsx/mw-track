import { BadRequestException, Injectable, Logger, NotFoundException } from '@nestjs/common';
import { ModuleRef } from '@nestjs/core';
import { Permission, PixelPlatform, Prisma, TrackingEvent, TrackingPixel, UserRole } from '@prisma/client';
import { PrismaService } from '../../prisma/prisma.service';
import { RedisService } from '../../redis/redis.service';
import { ProjectsService } from '../projects/projects.service';
import { FacebookCAPIService } from '../tracking/facebook-capi.service';
import { TikTokEventsService } from '../tracking/tiktok-events.service';
import { SnapchatCapiService } from '../tracking/snapchat-capi.service';
import { PixelProvider } from '../tracking/providers/pixel.provider.interface';
import { PixelsService } from './pixels.service';

// «Обучение пикселя» (запрос пользователя 2026-12-01, по образцу kosher-track): в пиксель
// досылаются уже случившиеся события реальных людей из выбранного проекта — подписки, диалоги
// (уходят как Contact), первые и повторные депозиты (оба как Purchase с суммой, решение
// пользователя). Ничего не выдумывается: каждое событие — настоящая строка TrackingEvent
// со своими fbc/fbp/IP/UA. Одно событие уходит в один пиксель не больше раза: результат
// пишется в TrackingEventDelivery (видно в «Логах пикселей»), уже отправленные пропускаются.
//
// Meta принимает события с сайта не старше 7 дней. По решению пользователя события старше
// уходят со временем отправки (человек и данные настоящие, время — момент обучения), поэтому
// периоды 14/28 дней работают.

export const TRAINING_KINDS = ['Subscribe', 'Contact', 'Purchase', 'RepeatPurchase'] as const;
export type TrainingKind = (typeof TRAINING_KINDS)[number];
export const TRAINING_PERIODS = [7, 14, 28] as const;

const MAX_EVENTS_PER_RUN = 5000;
const SEND_CONCURRENCY = 5;
const COOLDOWN_SECONDS = 3600;
const META_MAX_AGE_MS = 7 * 24 * 3600 * 1000 - 10 * 60 * 1000; // запас 10 минут

export interface TrainingStatus {
  status: 'running' | 'done' | 'failed';
  sourceProjectId: string;
  kinds: TrainingKind[];
  periodDays: number;
  total: number;
  sent: number;
  failed: number;
  startedAt: string;
  finishedAt?: string;
  error?: string;
  lastError?: string;
}

const statusKey = (pixelId: string) => `pixel-training:status:${pixelId}`;
const lockKey = (pixelId: string) => `pixel-training:lock:${pixelId}`;

@Injectable()
export class PixelTrainingService {
  private readonly logger = new Logger(PixelTrainingService.name);

  constructor(
    private prisma: PrismaService,
    private redis: RedisService,
    private moduleRef: ModuleRef,
    private pixelsService: PixelsService,
    private facebookCAPI: FacebookCAPIService,
    private tiktokEvents: TikTokEventsService,
    private snapchatCapi: SnapchatCapiService,
  ) {}

  private providerFor(platform: PixelPlatform): PixelProvider {
    const providers: Record<PixelPlatform, PixelProvider> = { FACEBOOK: this.facebookCAPI, TIKTOK: this.tiktokEvents, SNAPCHAT: this.snapchatCapi };
    return providers[platform];
  }

  private getProjectsService(): ProjectsService {
    return this.moduleRef.get(ProjectsService, { strict: false });
  }

  // Источник — любой проект компании, который сотрудник видит со статистикой (те же данные,
  // что он и так видит на странице проекта).
  private async sourceProjectIds(companyId: string, userId: string, role: UserRole): Promise<string[]> {
    return this.getProjectsService().getAccessibleProjectIds(companyId, userId, role, Permission.STATS_VIEW);
  }

  // Кандидаты на отправку: события «наших» клиентов (подписались через воронку) за период,
  // ещё не доставленные в этот пиксель. Тип депозита (первый/повторный) — по порядку покупок
  // клиента за всю историю, так же как ФД/РД считаются в статистике.
  private candidatesSql(projectIds: string[], since: Date, pixelId: string) {
    return Prisma.sql`
      SELECT e.id, e."projectId",
        CASE
          WHEN e."eventName" = 'Subscribe' THEN 'Subscribe'
          WHEN e."eventName" = 'Dialogue' THEN 'Contact'
          WHEN e."eventName" = 'Purchase' AND rk.n = 1 THEN 'Purchase'
          WHEN e."eventName" = 'Purchase' AND rk.n > 1 THEN 'RepeatPurchase'
        END AS kind
      FROM "TrackingEvent" e
      JOIN "Client" c ON c.id = e."clientId" AND c."subscribedAt" IS NOT NULL AND c."deletedAt" IS NULL
      LEFT JOIN LATERAL (
        SELECT (
          SELECT count(*) FROM "Purchase" p2
          WHERE p2."clientId" = pu."clientId"
            AND (p2."createdAt" < pu."createdAt" OR (p2."createdAt" = pu."createdAt" AND p2.id <= pu.id))
        ) AS n
        FROM "Purchase" pu
        WHERE e."eventName" = 'Purchase' AND pu.id = replace(e."eventId", e."projectId" || '_Purchase_', '')
      ) rk ON true
      WHERE e."projectId" IN (${Prisma.join(projectIds)})
        AND e."eventName" IN ('Subscribe', 'Dialogue', 'Purchase')
        AND e."createdAt" >= ${since}
        AND NOT EXISTS (
          SELECT 1 FROM "TrackingEventDelivery" d
          WHERE d."eventId" = e.id AND d."pixelId" = ${pixelId} AND d.status = 'sent'
        )`;
  }

  private sinceFor(periodDays: number): Date {
    return new Date(Date.now() - periodDays * 24 * 3600 * 1000);
  }

  private assertPeriod(periodDays: number) {
    if (!(TRAINING_PERIODS as readonly number[]).includes(periodDays)) {
      throw new BadRequestException('Период: 7, 14 или 28 дней');
    }
  }

  async getOptions(pixelId: string, companyId: string, userId: string, role: UserRole, periodDays: number) {
    this.assertPeriod(periodDays);
    const pixel = await this.pixelsService.findOne(pixelId, companyId, userId, role, [Permission.PIXELS_EDIT]);
    const projectIds = await this.sourceProjectIds(companyId, userId, role);
    const projects = projectIds.length
      ? await this.prisma.project.findMany({
          where: { id: { in: projectIds }, companyId, deletedAt: null },
          select: { id: true, name: true },
          orderBy: { name: 'asc' },
        })
      : [];

    const rows = projects.length
      ? await this.prisma.$queryRaw<{ projectId: string; kind: TrainingKind | null; n: number }[]>`
          SELECT x."projectId", x.kind, count(*)::int AS n
          FROM (${this.candidatesSql(projects.map((p) => p.id), this.sinceFor(periodDays), pixel.id)}) x
          WHERE x.kind IS NOT NULL
          GROUP BY 1, 2`
      : [];

    const empty = (): Record<TrainingKind, number> => ({ Subscribe: 0, Contact: 0, Purchase: 0, RepeatPurchase: 0 });
    const byProject = new Map(projects.map((p) => [p.id, empty()]));
    for (const r of rows) {
      const counts = byProject.get(r.projectId);
      if (counts && r.kind) counts[r.kind] = r.n;
    }

    const cooldownTtl = await this.redis.ttl(lockKey(pixel.id));
    return {
      pixelProjectId: pixel.projectId,
      sources: projects.map((p) => {
        const counts = byProject.get(p.id) ?? empty();
        return { projectId: p.id, name: p.name, counts, total: Object.values(counts).reduce((a, b) => a + b, 0) };
      }),
      cooldownSeconds: cooldownTtl > 0 ? cooldownTtl : 0,
      status: await this.getStatus(pixel.id),
    };
  }

  async getStatusChecked(pixelId: string, companyId: string, userId: string, role: UserRole): Promise<TrainingStatus | null> {
    const pixel = await this.pixelsService.findOne(pixelId, companyId, userId, role, [Permission.PIXELS_EDIT]);
    return this.getStatus(pixel.id);
  }

  private async getStatus(pixelId: string): Promise<TrainingStatus | null> {
    const raw = await this.redis.get(statusKey(pixelId));
    return raw ? (JSON.parse(raw) as TrainingStatus) : null;
  }

  private async saveStatus(pixelId: string, status: TrainingStatus) {
    await this.redis.set(statusKey(pixelId), JSON.stringify(status), 'EX', 7 * 24 * 3600);
  }

  async start(
    pixelId: string,
    companyId: string,
    userId: string,
    role: UserRole,
    input: { sourceProjectId: string; kinds: TrainingKind[]; periodDays: number },
  ): Promise<TrainingStatus> {
    this.assertPeriod(input.periodDays);
    const kinds = Array.from(new Set(input.kinds)).filter((k): k is TrainingKind => (TRAINING_KINDS as readonly string[]).includes(k));
    if (!kinds.length) throw new BadRequestException('Выберите хотя бы одно событие');

    const pixel = await this.pixelsService.findOne(pixelId, companyId, userId, role, [Permission.PIXELS_EDIT]);
    if (!pixel.isActive) throw new BadRequestException('Пиксель выключен');
    const allowed = await this.sourceProjectIds(companyId, userId, role);
    if (!allowed.includes(input.sourceProjectId)) throw new NotFoundException('Проект-источник не найден');

    const rows = await this.prisma.$queryRaw<{ id: string; kind: TrainingKind | null }[]>`
      SELECT x.id, x.kind
      FROM (${this.candidatesSql([input.sourceProjectId], this.sinceFor(input.periodDays), pixel.id)}) x
      WHERE x.kind IN (${Prisma.join(kinds)})
      LIMIT ${MAX_EVENTS_PER_RUN}`;
    if (!rows.length) throw new BadRequestException('Нет событий для отправки за выбранный период');

    // Не чаще раза в час на пиксель (как в kosher) — и заодно защита от двойного запуска.
    const locked = await this.redis.set(lockKey(pixel.id), '1', 'EX', COOLDOWN_SECONDS, 'NX');
    if (!locked) {
      const ttl = await this.redis.ttl(lockKey(pixel.id));
      throw new BadRequestException(`Обучение этого пикселя можно запускать раз в час. Подождите ещё ${Math.max(1, Math.ceil(ttl / 60))} мин.`);
    }

    const status: TrainingStatus = {
      status: 'running',
      sourceProjectId: input.sourceProjectId,
      kinds,
      periodDays: input.periodDays,
      total: rows.length,
      sent: 0,
      failed: 0,
      startedAt: new Date().toISOString(),
    };
    await this.saveStatus(pixel.id, status);

    // Отправка идёт в фоне: ответ сразу, прогресс — через GET статуса. Если процесс
    // перезапустится посреди отправки, уже доставленное записано в TrackingEventDelivery,
    // повторный запуск (после часа) дошлёт остальное без дублей.
    void this.run(pixel, rows.map((r) => r.id), status).catch(async (error) => {
      this.logger.error(`Pixel training ${pixel.id} failed: ${(error as Error).message}`);
      await this.saveStatus(pixel.id, { ...status, status: 'failed', error: (error as Error).message, finishedAt: new Date().toISOString() });
    });

    return status;
  }

  private async run(pixel: TrackingPixel, eventIds: string[], status: TrainingStatus) {
    const provider = this.providerFor(pixel.platform);
    const now = Date.now();

    for (let i = 0; i < eventIds.length; i += SEND_CONCURRENCY) {
      const chunk = eventIds.slice(i, i + SEND_CONCURRENCY);
      const events = await this.prisma.trackingEvent.findMany({ where: { id: { in: chunk } } });
      await Promise.all(
        events.map(async (event) => {
          try {
            const ok = await this.sendOne(provider, pixel, event, now);
            if (ok.success) status.sent++;
            else {
              status.failed++;
              status.lastError = ok.error;
            }
          } catch (error) {
            status.failed++;
            status.lastError = (error as Error).message;
          }
        }),
      );
      await this.saveStatus(pixel.id, status);
    }

    await this.saveStatus(pixel.id, { ...status, status: 'done', finishedAt: new Date().toISOString() });
    this.logger.log(`Pixel training ${pixel.id}: sent ${status.sent}, failed ${status.failed} of ${status.total}`);
  }

  private async sendOne(provider: PixelProvider, pixel: TrackingPixel, event: TrackingEvent, now: number) {
    // Старше окна Meta (7 дней) — время отправки, иначе платформа отклонит событие целиком.
    const tooOld = now - new Date(event.eventTime).getTime() > META_MAX_AGE_MS;
    const toSend: TrackingEvent = tooOld ? { ...event, eventTime: new Date(now) } : event;

    const result = await provider.sendEvent(toSend, pixel);
    const errorText = result.error ?? (result.warning ? `⚠ ${result.warning}` : undefined);
    const requestPayload = (result.requestPayload as Prisma.InputJsonValue | undefined) ?? Prisma.JsonNull;
    const responsePayload = (result.responsePayload as Prisma.InputJsonValue | undefined) ?? Prisma.JsonNull;
    const data = {
      status: result.success ? 'sent' : 'error',
      externalEventId: result.externalEventId,
      error: errorText,
      requestPayload,
      responsePayload,
      httpStatus: result.httpStatus,
    };
    await this.prisma.trackingEventDelivery.upsert({
      where: { eventId_pixelId: { eventId: event.id, pixelId: pixel.id } },
      create: { eventId: event.id, pixelId: pixel.id, ...data },
      update: { ...data, sentAt: new Date() },
    });
    return { success: result.success, error: errorText };
  }
}
