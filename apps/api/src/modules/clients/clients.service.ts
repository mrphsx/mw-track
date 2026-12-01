import { Injectable, Logger, NotFoundException } from '@nestjs/common';
import { ChannelType, Client, DialogueSource, Prisma, UserRole } from '@prisma/client';
import { PrismaService } from '../../prisma/prisma.service';
import { resolveStatsPeriod } from '../../common/timezone.util';
import { formatUserName } from '../../common/user-name.util';
import { buildCsv, withUtf8Bom } from '../../common/csv.util';
import { TrackingService } from '../tracking/tracking.service';
import { ClientFiltersDto } from './dto/client-filters.dto';
import { PushFilterDto } from './dto/push-filter.dto';
import { ClientsRepository, CrossProjectOverlapMatch } from './clients.repository';

export class ClientLimitReachedException extends Error {
  constructor() {
    super('Достигнут лимит клиентов для этого тарифного плана');
  }
}

export interface FindOrCreateClientInput {
  projectId: string;
  // Каким лендингом привлечён — см. Client.landingId в schema.prisma. Первое известное
  // значение побеждает (см. ветку "existing" ниже), как и для fbclid/ttclid.
  landingId?: string;
  // Через какую группу A/B/n-теста пришёл (запрос пользователя 2026-08-20) — см.
  // Client.abTestGroupId в schema.prisma, тот же принцип "первое известное значение
  // побеждает", что и у landingId.
  abTestGroupId?: string;
  // Реальная invite-ссылка заявки на вступление (запрос пользователя 2026-08-31) — см.
  // Client.tgInviteLink в schema.prisma.
  tgInviteLink?: string;
  channelType: ChannelType;
  tgUserId?: string;
  tgUsername?: string;
  tgFirstName?: string;
  tgLastName?: string;
  tgLanguage?: string;
  tgIsPremium?: boolean;
  tgPhotoUrl?: string;
  waPhone?: string;
  waName?: string;
  igUserId?: string;
  igUsername?: string;
  // Анонимный визитор чистого веб-сайта (ChannelType.WEBSITE, запрос пользователя 2026-09-03) —
  // см. Client.visitorId в schema.prisma. 4-я и последняя ветка приоритета в buildIdentityWhere.
  visitorId?: string;
  // ID лида во внешней системе (единый API событий, 2026-11-05).
  externalId?: string;
  email?: string;
  phone?: string;
  ipAddress?: string;
  userAgent?: string;
  // Advanced Matching для Facebook (запрос пользователя 2026-07-29, сверка с реальным примером
  // конкурента) — тем же путём, что ipAddress/userAgent выше: start:<code>/landing-visit-
  // attribution Redis-мосты → сюда → TrackingService.resolveAttribution достаёт из Client для
  // отложенных Telegram-событий, которым неоткуда взять их "живьём".
  fbp?: string;
  countryCode?: string;
  utmSource?: string;
  utmMedium?: string;
  utmCampaign?: string;
  utmContent?: string;
  utmTerm?: string;
  fbclid?: string;
  ttclid?: string;
  scclid?: string;
  subscribedAt?: Date;
  // Вступил в приватный канал не через нашу заявку (запрос пользователя 2026-07-21) — см.
  // Client.externalSubscribedAt в schema.prisma. Используется вместе с markSubscribed: false —
  // человек остаётся "внешним контактом" (subscribedAt не ставится), но с реальной датой
  // вступления вместо пустой.
  externalSubscribedAt?: Date;
  // Приблизительная страна из кэша визита на лендинг (см. LandingRendererService/
  // TelegramProvider.getCachedLandingCountry) — приоритетнее geo-по-IP ниже, если передана явно.
  country?: string;
  // Пиксель + рекламные макросы (запрос пользователя 2026-07-04, трекинг-ссылки лендинга) —
  // персистится тем же путём, что и fbclid/utm выше (start:<code> Redis-блок → updateTracking).
  pixelId?: string;
  adId?: string;
  adName?: string;
  adsetId?: string;
  adsetName?: string;
  campaignId?: string;
  campaignName?: string;
  placement?: string;
  siteSourceName?: string;
  // Метка баера (Фаза 3.6, Team Analytics) — тот же путь, что и pixelId/adId выше
  // (start:<code> Redis-блок → сюда), либо landing-visit-buyer:<landingId> для
  // PRIVATE_CHANNEL_REQUEST (см. TelegramProvider.handleJoinRequest).
  buyerId?: string;
  // Ложится в isSubscribed/subscribedAt только когда true (по умолчанию, если не передано —
  // для обратной совместимости со всеми явными "это реальное событие подписки" вызовами:
  // handleJoinRequest/handleChatMemberUpdate/WhatsApp/Instagram). false — используется
  // ТОЛЬКО для холодных контактов, см. recordInboundMessage ниже и баг-репорт пользователя
  // 2026-07-17 ("написал клиент который перешёл не по нашей ссылке... систем его сразу
  // добавила в список клиентов и диалоги нашей системы").
  markSubscribed?: boolean;
}

// Потолок на длину каждого списка подсказок фильтра — не бизнес-ограничение, а защита от
// запроса, который на проекте с десятками тысяч разных объявлений вернул бы гигантский JSON.
// Сам выпадающий список на фронте ещё и ищет по вводу, так что показывать больше незачем.
const FILTER_OPTIONS_CAP = 1000;

// Поля, описывающие один визит (откуда человек пришёл).
const ATTRIBUTION_FIELDS = [
  'utmSource', 'utmMedium', 'utmCampaign', 'utmContent', 'utmTerm',
  'fbclid', 'ttclid', 'scclid', 'landingId', 'abTestGroupId', 'pixelId',
  'adId', 'adName', 'adsetId', 'adsetName', 'campaignId', 'campaignName',
  'placement', 'siteSourceName', 'buyerId',
] as const;

type AttributionField = (typeof ATTRIBUTION_FIELDS)[number];
type AttributionValues = Partial<Record<AttributionField, string | null | undefined>>;

function clickPlatform(v: AttributionValues): 'FACEBOOK' | 'TIKTOK' | 'SNAPCHAT' | null {
  if (v.fbclid) return 'FACEBOOK';
  if (v.ttclid) return 'TIKTOK';
  if (v.scclid) return 'SNAPCHAT';
  return null;
}

// Слияние атрибуции существующего клиента с новым визитом (2026-10-21). Остаётся правило
// «первое известное значение»: пустые поля дополняются. Но если клиент уже пришёл с одной
// рекламной платформы, а новый визит — с другой (был fbclid, пришёл ttclid или наоборот),
// новый визит игнорируется целиком. Раньше такой человек получал баера и ttclid из TikTok-
// визита при fbclid/пикселе/кампании из Facebook, и топ баеров переставал сходиться с топом
// источников (живой случай ROLANDO ACUNA, 12–18.10: $166 FB-клиента у TikTok-баера).
function mergeAttribution(existing: AttributionValues, incoming: AttributionValues): Record<AttributionField, string | null> {
  const was = clickPlatform(existing);
  const now = clickPlatform(incoming);
  const crossPlatform = !!was && !!now && was !== now;
  return Object.fromEntries(
    ATTRIBUTION_FIELDS.map((f) => [f, crossPlatform ? (existing[f] ?? null) : (existing[f] ?? incoming[f] ?? null)]),
  ) as Record<AttributionField, string | null>;
}

@Injectable()
export class ClientsService {
  private readonly logger = new Logger(ClientsService.name);

  constructor(
    private prisma: PrismaService,
    private repository: ClientsRepository,
    private trackingService: TrackingService,
  ) {}

  async findOrCreate(data: FindOrCreateClientInput): Promise<Client> {
    const where = this.buildIdentityWhere(data.projectId, data);
    const existing = await this.prisma.client.findFirst({ where });

    if (existing) {
      // markSubscribed: false (запрос пользователя 2026-07-21, вступление в канал не через
      // нашу заявку) — раньше эта ветка безусловно ставила isSubscribed:true/subscribedAt
      // даже для холодных внешних контактов, потому что единственный вызывающий с
      // markSubscribed:false (recordInboundMessage) никогда не попадал сюда (сначала проверяет
      // findByTgId). Теперь появился второй вызывающий с markSubscribed:false, который МОЖЕТ
      // найти existing — не должен превращать внешний контакт в настоящую подписку воронки.
      const shouldMarkSubscribed = data.markSubscribed !== false;
      // Атрибуция — см. mergeAttribution: визит с другой рекламной платформы не смешивается с первым.
      const attribution = mergeAttribution(existing, data);
      return this.prisma.client.update({
        where: { id: existing.id },
        data: {
          isSubscribed: shouldMarkSubscribed ? true : existing.isSubscribed,
          isBotActive: true,
          lastActiveAt: new Date(),
          subscribedAt: shouldMarkSubscribed ? (existing.subscribedAt ?? data.subscribedAt ?? new Date()) : existing.subscribedAt,
          tgUsername: data.tgUsername ?? existing.tgUsername,
          tgFirstName: data.tgFirstName ?? existing.tgFirstName,
          tgLastName: data.tgLastName ?? existing.tgLastName,
          tgLanguage: data.tgLanguage ?? existing.tgLanguage,
          tgIsPremium: data.tgIsPremium ?? existing.tgIsPremium,
          tgPhotoUrl: data.tgPhotoUrl ?? existing.tgPhotoUrl,
          country: existing.country ?? data.country,
          ...attribution,
          fbp: existing.fbp ?? data.fbp,
          ipAddress: existing.ipAddress ?? data.ipAddress,
          userAgent: existing.userAgent ?? data.userAgent,
          countryCode: existing.countryCode ?? data.countryCode,
          tgInviteLink: existing.tgInviteLink ?? data.tgInviteLink,
          externalSubscribedAt: existing.externalSubscribedAt ?? data.externalSubscribedAt,
          visitorId: existing.visitorId ?? data.visitorId,
        },
      });
    }

    const project = await this.prisma.project.findUniqueOrThrow({
      where: { id: data.projectId },
      select: { companyId: true },
    });
    const company = await this.prisma.company.findUniqueOrThrow({ where: { id: project.companyId } });

    if (company.currentClients >= company.maxClients) {
      throw new ClientLimitReachedException();
    }

    const geo = data.ipAddress ? await this.getGeoByIp(data.ipAddress) : {};

    const client = await this.prisma.client.create({
      data: {
        companyId: project.companyId,
        projectId: data.projectId,
        landingId: data.landingId,
        abTestGroupId: data.abTestGroupId,
        tgInviteLink: data.tgInviteLink,
        channelType: data.channelType,
        tgUserId: data.tgUserId,
        tgUsername: data.tgUsername,
        tgFirstName: data.tgFirstName,
        tgLastName: data.tgLastName,
        tgLanguage: data.tgLanguage,
        tgIsPremium: data.tgIsPremium,
        tgPhotoUrl: data.tgPhotoUrl,
        waPhone: data.waPhone,
        waName: data.waName,
        igUserId: data.igUserId,
        igUsername: data.igUsername,
        visitorId: data.visitorId,
        externalId: data.externalId,
        email: data.email,
        phone: data.phone,
        ipAddress: data.ipAddress,
        userAgent: data.userAgent,
        utmSource: data.utmSource,
        utmMedium: data.utmMedium,
        utmCampaign: data.utmCampaign,
        utmContent: data.utmContent,
        utmTerm: data.utmTerm,
        fbclid: data.fbclid,
        ttclid: data.ttclid,
        scclid: data.scclid,
        fbp: data.fbp,
        countryCode: data.countryCode ?? geo.countryCode,
        pixelId: data.pixelId,
        adId: data.adId,
        adName: data.adName,
        adsetId: data.adsetId,
        adsetName: data.adsetName,
        campaignId: data.campaignId,
        campaignName: data.campaignName,
        placement: data.placement,
        siteSourceName: data.siteSourceName,
        buyerId: data.buyerId,
        country: data.country ?? geo.country,
        city: geo.city,
        externalSubscribedAt: data.externalSubscribedAt,
        // markSubscribed:false — холодный контакт (написал не через наш лендинг/канал/
        // трекинг-ссылку): Client всё равно нужен, чтобы вести с ним диалог в CRM, но он не
        // должен считаться нашим подписчиком/влиять на статистику воронки, пока не появится
        // реальная атрибуция (join-request по нашей ссылке и т.п.).
        isSubscribed: data.markSubscribed !== false,
        subscribedAt: data.markSubscribed !== false ? (data.subscribedAt ?? new Date()) : null,
        lastActiveAt: new Date(),
      },
    });

    await this.prisma.company.update({
      where: { id: project.companyId },
      data: { currentClients: { increment: 1 } },
    });

    return client;
  }

  async updateTracking(
    tgUserId: string,
    projectId: string,
    data: {
      fbclid?: string;
      ttclid?: string;
      scclid?: string;
      // Запрос пользователя 2026-07-29 — тот же баг, что нашли для findOrCreate/
      // recordInboundMessage: этот путь (start:<code>, BOT_DIRECT/PERSONAL_DM) раньше вообще
      // не принимал ip/userAgent/fbp/countryCode, хотя они уже есть в том же Redis-блоке
      // рядом с fbclid — просто не были объявлены в этой сигнатуре.
      ipAddress?: string;
      userAgent?: string;
      fbp?: string;
      countryCode?: string;
      utmSource?: string;
      utmCampaign?: string;
      pixelId?: string;
      adId?: string;
      adName?: string;
      adsetId?: string;
      adsetName?: string;
      campaignId?: string;
      campaignName?: string;
      placement?: string;
      siteSourceName?: string;
      buyerId?: string;
    },
  ) {
    const client = await this.prisma.client.findFirst({ where: { projectId, tgUserId } });
    if (!client) return null;

    // Раньше новые значения перезаписывали старые по одному полю — теперь общее правило
    // mergeAttribution (первое известное значение, без смешивания платформ), как в findOrCreate.
    const attribution = mergeAttribution(client, data);

    return this.prisma.client.update({
      where: { id: client.id },
      data: {
        ...attribution,
        ipAddress: data.ipAddress ?? client.ipAddress,
        userAgent: data.userAgent ?? client.userAgent,
        fbp: data.fbp ?? client.fbp,
        countryCode: data.countryCode ?? client.countryCode,
      },
    });
  }

  // updateMany вместо findFirst+update — это вызывается из catch-блока отправки
  // сообщения (best-effort), не должно бросать, если клиент почему-то не нашёлся
  async markBotBlocked(tgUserId: string, projectId: string) {
    return this.prisma.client.updateMany({
      where: { projectId, tgUserId },
      data: { isBotActive: false },
    });
  }

  // Прямой сигнал разблокировки от Telegram (my_chat_member, chat.type==='private',
  // new_chat_member.status==='member') — см. TelegramProvider.handleMemberUpdate. Не трогает
  // botActivatedAt/firstDialogueAt — это не сообщение, просто смена статуса участника, а не
  // диалог.
  async markBotUnblocked(tgUserId: string, projectId: string) {
    return this.prisma.client.updateMany({
      where: { projectId, tgUserId },
      data: { isBotActive: true },
    });
  }

  // Баг найден 2026-07-21 (запрос пользователя: "для внешних контактов у всех написано что
  // отписались, хотя они не отписались") — вызывается из TelegramProvider.handleMemberUpdate
  // на любое "покинул канал" chat_member-событие, БЕЗ проверки tgMode (в отличие от ветки
  // подписки чуть выше по коду, которая явно пропускает PRIVATE_CHANNEL_REQUEST). Внешние
  // холодные контакты (subscribedAt: null, просто написали в личку/боту) могут состоять в
  // канале другим путём (не через нашу заявку) — их уход из канала раньше безусловно ставил
  // unsubscribedAt, хотя подписки через нашу воронку у них никогда не было. Теперь трогаем
  // только тех, у кого subscribedAt реально был задан.
  // Доп. правка 2026-07-24 (запрос пользователя: "почему нельзя отслеживать если [внешний]
  // отписался и задать как всем дату отписки") — второй updateMany теперь пишет уход внешнего
  // контакта из канала в отдельное externalUnsubscribedAt (НЕ в unsubscribedAt — тот статус,
  // что чинили 2026-07-21, остаётся зарезервирован за настоящей подпиской через воронку).
  async markUnsubscribed(tgUserId: string, projectId: string) {
    const client = await this.prisma.client.findFirst({ where: { projectId, tgUserId } });
    if (!client) return;
    const now = new Date();

    if (client.subscribedAt) {
      await this.prisma.client.update({
        where: { id: client.id },
        data: { isSubscribed: false, unsubscribedAt: now },
      });
      // Unsubscribe-событие в Facebook/TikTok (запрос пользователя 2026-07-29: "добавь события
      // отписки как с подпиской") — только для настоящих подписчиков воронки (у которых был
      // Subscribe), не для внешних контактов (ветка ниже) — той же логике, что и сам Subscribe
      // никогда не отправлялся для внешних. clientId передан явно — идёт через тот же
      // TrackingService.resolveAttribution, что и Subscribe (fbc/fbp/ip/userAgent/countryCode
      // подтягиваются из этого же Client), включая hasAdAttribution-гейт и
      // disabledTrackingEvents-свитч (см. TRACKING_EVENT_TYPES).
      await this.trackingService.recordEvent(projectId, {
        eventName: 'Unsubscribe',
        clientId: client.id,
        tgUserId,
        landingId: client.landingId ?? undefined,
        abTestGroupId: client.abTestGroupId ?? undefined,
        source: 'SERVER',
      });
    } else if (client.externalSubscribedAt) {
      await this.prisma.client.update({
        where: { id: client.id },
        data: { externalUnsubscribedAt: now },
      });
    }
  }

  // Только для GET /clients/:id/avatar (ClientsController) — не через ChannelsService
  // (см. комментарий там, ClientsModule/ChannelsModule не связаны напрямую после
  // circular-DI инцидента), простой прямой prisma-запрос вместо этого.
  async getChannelBotToken(projectId: string): Promise<{ id: string; tgBotToken: string | null } | null> {
    return this.prisma.channel.findFirst({ where: { projectId }, select: { id: true, tgBotToken: true } });
  }

  // Без учёта регистра: Telegram не различает @Maria_Lopez и @maria_lopez, а менеджер набирает
  // имя как запомнил. Если под одним именем осталось несколько записей (человек сменил имя, а
  // другой занял старое), берём ту, что активна последней.
  async findByUsername(username: string, projectId: string): Promise<Client | null> {
    return this.prisma.client.findFirst({
      where: { projectId, tgUsername: { equals: username, mode: 'insensitive' }, deletedAt: null },
      orderBy: { lastActiveAt: { sort: 'desc', nulls: 'last' } },
    });
  }

  async findByTgId(tgUserId: string, projectId: string): Promise<Client | null> {
    return this.prisma.client.findFirst({ where: { projectId, tgUserId, deletedAt: null } });
  }

  // Единая точка учёта диалога (запрос пользователя 2026-07-04) — вызывается и из
  // TelegramProvider.handleIncomingText (бот-каналы: Client там уже существует с момента
  // подписки), и из TelegramPersonalService (PERSONAL_DM через MTProto — там Client чаще
  // всего ещё не существует, отдельного события "подписки" для личных диалогов нет, первое
  // сообщение и есть первое знакомство). landingId — только для PERSONAL_DM, где атрибуция
  // разбирается из предзаполненного текста первого сообщения (см. TelegramPersonalService).
  async recordInboundMessage(
    projectId: string,
    data: {
      tgUserId: string;
      tgUsername?: string;
      tgFirstName?: string;
      tgLastName?: string;
      landingId?: string;
      abTestGroupId?: string;
      buyerId?: string;
      // Полный блок атрибуции — только для случая, когда клиента ещё нет и его создаёт
      // findOrCreate ниже (баг-репорт пользователя 2026-07-23: для BOT_DIRECT первое /start
      // одновременно создаёт клиента И шлёт Dialogue-событие; если атрибуцию писать отдельным
      // updateTracking ПОСЛЕ этого метода, событие уже уйдёт без неё — см. handleStart).
      fbclid?: string;
      ttclid?: string;
      scclid?: string;
      // Запрос пользователя 2026-07-29 — тот же гэп, что и в findOrCreate/updateTracking:
      // ip/userAgent/fbp/countryCode доступны в том же атрибуционном блоке, но раньше не
      // объявлялись в этой сигнатуре и терялись здесь тоже.
      ipAddress?: string;
      userAgent?: string;
      fbp?: string;
      countryCode?: string;
      utmSource?: string;
      utmCampaign?: string;
      pixelId?: string;
      adId?: string;
      adName?: string;
      adsetId?: string;
      adsetName?: string;
      campaignId?: string;
      campaignName?: string;
      placement?: string;
      siteSourceName?: string;
      // Всегда false для вызовов из TelegramPersonalService (правка 2026-07-21 — у личного
      // аккаунта, включая PERSONAL_DM, нет реального понятия "подписчик", только диалог, см.
      // комментарий в telegram-personal.service.ts). Для бот-каналов первое сообщение от
      // человека, которого ещё нет в базе, значит он написал НЕ через нашу воронку — баг-репорт
      // пользователя 2026-07-17: такой Client не должен считаться подписчиком/попадать в
      // нашу статистику.
      treatAsSubscriber: boolean;
      // true только когда сообщение реально пришло через БОТА (TelegramProvider), не через
      // личный MTProto-аккаунт (TelegramPersonalService) — баг-репорт пользователя
      // 2026-07-17: пуши падали с "chat not found" для клиентов, у которых firstDialogueAt
      // (общее поле на оба источника) был выставлен исключительно перепиской с личным
      // аккаунтом — у бота с ними чата никогда не было. См. botActivatedAt в schema.prisma.
      viaBot: boolean;
      // Только для tgMode === 'BOT_DIRECT' (запрос пользователя 2026-07-21, продолжение правки
      // "диалог только с личкой") — у этого режима канала вообще нет, вся переписка и есть
      // диалог, отдельного личного аккаунта в паре с ним обычно не бывает. Остальные режимы
      // (PRIVATE_CHANNEL_REQUEST/PUBLIC_CHANNEL_DIRECT) по-прежнему считают диалог только через
      // личный аккаунт — там бот отвечает за подписку/канал, а личка за настоящий диалог.
      countBotAsDialogue?: boolean;
      // Сообщение в личку — диалог (воронка проекта, 2026-10-24: dialoguePersonalMessage).
      // undefined = true — как было до настройки воронки.
      countPersonalAsDialogue?: boolean;
    },
  ): Promise<void> {
    let client = await this.findByTgId(data.tgUserId, projectId);
    if (!client) {
      client = await this.findOrCreate({
        projectId,
        landingId: data.landingId,
        abTestGroupId: data.abTestGroupId,
        buyerId: data.buyerId,
        fbclid: data.fbclid,
        ttclid: data.ttclid,
        scclid: data.scclid,
        ipAddress: data.ipAddress,
        userAgent: data.userAgent,
        fbp: data.fbp,
        countryCode: data.countryCode,
        utmSource: data.utmSource,
        utmCampaign: data.utmCampaign,
        pixelId: data.pixelId,
        adId: data.adId,
        adName: data.adName,
        adsetId: data.adsetId,
        adsetName: data.adsetName,
        campaignId: data.campaignId,
        campaignName: data.campaignName,
        placement: data.placement,
        siteSourceName: data.siteSourceName,
        tgUserId: data.tgUserId,
        tgUsername: data.tgUsername,
        tgFirstName: data.tgFirstName,
        tgLastName: data.tgLastName,
        channelType: 'TELEGRAM',
        markSubscribed: data.treatAsSubscriber,
      });
    }

    // "Диалог" (запрос пользователя 2026-07-21: "диалог должен считаться именно с личкой, а не
    // с ботом") — firstDialogueAt/lastDialogueAt/dialogueMessageCount и Dialogue-событие
    // фиксируются для сообщений с личного MTProto-аккаунта (viaBot: false) ВСЕГДА, а для
    // сообщений через бота (viaBot: true) — только если countBotAsDialogue (т.е. tgMode ===
    // 'BOT_DIRECT', см. комментарий у поля выше). Для PRIVATE_CHANNEL_REQUEST/
    // PUBLIC_CHANNEL_DIRECT сообщение через бота по-прежнему обновляет только
    // botActivatedAt/isBotActive ниже — отдельный, не отменённый механизм (доказательство, что
    // бот технически может прислать пуш), не диалог. Пока у такого проекта не подключён личный
    // аккаунт, "Диалог" будет пустым для всех клиентов — это ожидаемо, подтверждено
    // пользователем.
    if (data.viaBot && !data.countBotAsDialogue) {
      const patch: Prisma.ClientUpdateInput = {};
      // Тот же смысл, что и раньше: единственное надёжное доказательство "бот технически может
      // прислать этому клиенту пуш"; сброс isBotActive — тот же баг-репорт 2026-07-17
      // ("после того как пользователь написал боту и активировал его... бот не пишется как
      // активированным").
      if (!client.botActivatedAt) patch.botActivatedAt = new Date();
      if (client.isBotActive === false) patch.isBotActive = true;
      if (Object.keys(patch).length) {
        await this.prisma.client.update({ where: { id: client.id }, data: patch });
      }
      return;
    }

    // BOT_DIRECT (countBotAsDialogue) — сообщение через бота само по себе И диалог, И
    // доказательство "бот может прислать пуш" одновременно, обновляем оба набора полей.
    if (data.viaBot && data.countBotAsDialogue) {
      const patch: Prisma.ClientUpdateInput = {};
      if (!client.botActivatedAt) patch.botActivatedAt = new Date();
      if (client.isBotActive === false) patch.isBotActive = true;
      if (Object.keys(patch).length) {
        await this.prisma.client.update({ where: { id: client.id }, data: patch });
      }
    }

    if (!data.viaBot && data.countPersonalAsDialogue === false) return;

    await this.applyDialogueUpdate(
      projectId,
      client,
      data.landingId,
      data.viaBot && data.countBotAsDialogue ? 'BOT_DIRECT' : 'PERSONAL_ACCOUNT',
    );
  }

  // Общий хвост "зафиксировать диалог" — вынесен из recordInboundMessage (запрос
  // пользователя 2026-07-21), чтобы им же могли воспользоваться оба ручных пути (см.
  // recordManualDialogue ниже: подтверждение менеджером через бота И кнопка в списке
  // клиентов) без дублирования isFirstMessage-логики и условий отправки Dialogue-события.
  // isFirstMessage — и есть проверка "диалог уже зарегистрирован?" из требования пользователя
  // "каждый вариант должен сначала проверить... перед тем как посылать его ещё раз": все три
  // способа (бот/личный аккаунт, менеджер, кнопка в CRM) сходятся сюда, событие в Facebook/
  // TikTok уходит только один раз, за какой бы способ ни отвечало первое срабатывание.
  // source — Client.dialogueSource (запрос пользователя 2026-07-23: "сделай чтобы можно было
  // технически отследить откуда зарегистрирован диалог" — баг-репорт про диалог, отмеченный у
  // клиента, который реально не писал) — записывается только один раз, вместе с
  // firstDialogueAt, повторные сообщения из другого источника её не переписывают.
  private async applyDialogueUpdate(
    projectId: string,
    client: Client,
    landingId: string | undefined,
    source: DialogueSource,
  ): Promise<void> {
    const isFirstMessage = !client.firstDialogueAt;
    const now = new Date();
    await this.prisma.client.update({
      where: { id: client.id },
      data: {
        firstDialogueAt: client.firstDialogueAt ?? now,
        lastDialogueAt: now,
        dialogueMessageCount: { increment: 1 },
        dialogueSource: client.dialogueSource ?? source,
      },
    });

    if (isFirstMessage) {
      // forceSend: MANAGER_CONFIRM/CRM_BUTTON — сотрудник вручную зафиксировал диалог (запрос
      // пользователя 2026-07-27: выключенный свитч "Диалог" должен гасить только автоматическое
      // обнаружение — PERSONAL_ACCOUNT/BOT_DIRECT, реальное входящее сообщение), не ручную
      // отправку.
      await this.trackingService.recordEvent(projectId, {
        eventName: 'Dialogue',
        clientId: client.id,
        tgUserId: client.tgUserId ?? undefined,
        landingId: client.landingId ?? landingId,
        abTestGroupId: client.abTestGroupId ?? undefined,
        source: 'SERVER',
        forceSend: source === 'MANAGER_CONFIRM' || source === 'CRM_BUTTON',
      });
    }
  }

  // Ручная фиксация диалога (запрос пользователя 2026-07-21) — два вызывающих: (1)
  // TelegramProvider, после того как менеджер переслал боту сообщение клиента и подтвердил
  // ("Да") — для команд, не подключающих личный MTProto-аккаунт; (2) ClientsController, кнопка
  // "Зарегистрировать диалог" прямо в списке клиентов — для тех же случаев, но без Telegram-
  // бота вообще (клиент ведётся в другом канале целиком). projectId передан явно и
  // проверяется — защита от подделанного clientId (чужого проекта/callback_data).
  // Возвращает true, если диалог записан впервые (и событие ушло в пиксели), false — если он уже
  // был зарегистрирован раньше: бот менеджера показывает это в ответе.
  // Диалог по событию из единого API (2026-11-05) — для лидов без Telegram, тем же правилом.
  async recordApiDialogue(projectId: string, client: Client): Promise<void> {
    await this.applyDialogueUpdate(projectId, client, undefined, 'BOT_DIRECT');
  }

  async recordManualDialogue(clientId: string, projectId: string, source: 'MANAGER_CONFIRM' | 'CRM_BUTTON'): Promise<boolean> {
    const client = await this.prisma.client.findFirst({ where: { id: clientId, projectId, deletedAt: null } });
    if (!client) throw new NotFoundException('Клиент не найден');
    await this.applyDialogueUpdate(projectId, client, undefined, source);
    return !client.firstDialogueAt;
  }

  // companyId передаётся явно (а не доверяется только Prisma-middleware), потому что
  // этот метод дёргается и из HTTP-контроллера (контекст есть), и потенциально из
  // фоновых задач (BullMQ воркер в 1.7/1.8, контекста AsyncLocalStorage там нет)
  async findOne(id: string, companyId: string): Promise<Client> {
    const client = await this.prisma.client.findFirst({
      where: { id, companyId, deletedAt: null },
      include: { _count: { select: { purchases: true } } },
    });
    if (!client) throw new NotFoundException('Клиент не найден');
    return client;
  }

  // Полная карточка клиента (запрос пользователя 2026-07-24: "нужно показать все данные чтобы
  // баера видели, пикселя, кампании, sources все, с какого лэндинга и так далее") — buyerId/
  // pixelId это мягкие ссылки без @relation (см. комментарий у полей в schema.prisma), поэтому
  // имя баера/лейбл пикселя резолвятся отдельными запросами, тот же приём, что уже использует
  // ProjectsService.getLeaderboards. Отдельный метод, а не обогащение самого findOne — тот
  // используется ещё в десятке мест только для проверки владения перед мутацией, где эти три
  // лишних запроса были бы не нужны.
  // canViewTrafficSource — Operator не видит рекламную атрибуцию (запрос пользователя
  // 2026-07-30) — сервер отдаёт флаг, фронт (client-detail-drawer.tsx) прячет секцию целиком.
  async getClientDetail(id: string, companyId: string, canViewTrafficSource: boolean) {
    const client = await this.findOne(id, companyId);

    const [landing, buyer, pixel, botLink] = await Promise.all([
      client.landingId ? this.prisma.landing.findUnique({ where: { id: client.landingId }, select: { name: true } }) : null,
      client.buyerId ? this.prisma.user.findUnique({ where: { id: client.buyerId }, select: { firstName: true, lastName: true } }) : null,
      client.pixelId ? this.prisma.trackingPixel.findUnique({ where: { id: client.pixelId }, select: { label: true, platform: true } }) : null,
      // Ссылка на бота — источник клиента при трафике напрямую в бота (2026-10-23).
      client.botLinkId ? this.prisma.botLink.findUnique({ where: { id: client.botLinkId }, select: { name: true } }) : null,
    ]);

    return {
      ...client,
      landingName: landing?.name ?? null,
      buyerName: buyer ? formatUserName(buyer) : null,
      pixelLabel: pixel ? pixel.label || pixel.platform : null,
      botLinkName: botLink?.name ?? null,
      canViewTrafficSource,
    };
  }

  // canViewCrossProject — запрос пользователя 2026-07-30: у каждого клиента показываем метку
  // "есть ли он ещё в каком-то нашем проекте". С правом CLIENTS_VIEW_CROSS_PROJECT (на ЭТОМ
  // проекте, не на "том другом") — точно какие каналы, дата вступления, диалог там или нет.
  // Без права — только сам факт пересечения + было ли где-то диалог и когда (без имён
  // проектов/каналов). Elevated-роли (Owner/Admin) всегда видят полную деталь — companyId и
  // canViewCrossProject уже решены вызывающим контроллером (hasPermission сама бывает elevated
  // bypass), сюда приходит готовый bool.
  // Значения для выпадающих списков фильтра кампании/группы объявлений/объявления (запрос
  // пользователя 2026-10-02: "сделай дропдаун, чтобы можно было выбрать из существующих, собери
  // просто по клиентам эти данные") — раньше это были поля свободного ввода, в которых легко
  // опечататься и ничего не найти. Страна сознательно НЕ здесь: её список берётся из полного
  // ISO-справочника на фронте (тот же COUNTRY_OPTIONS, что уже у условий клоакинга) — показывать
  // только встречавшиеся у клиентов страны там незачем, набор стран конечен и известен заранее.
  //
  // groupBy, а не findMany+distinct: distinct у Prisma применяется уже после выборки, поэтому в
  // паре с take молча отдаёт меньше значений, чем есть; GROUP BY считает в самой базе.
  async getFilterOptions(projectId: string, scopedBuyerId?: string, canViewTrafficSource = true) {
    // Тот же критерий, что и у findMany/exportClientsCsv: оператор не видит рекламную атрибуцию
    // ни в списке, ни в карточке, ни в экспорте — значит и подсказок для неё быть не должно.
    if (!canViewTrafficSource) return { campaignNames: [], adsetNames: [], adNames: [], buyers: [] };

    const base: Prisma.ClientWhereInput = {
      projectId,
      deletedAt: null,
      ...(scopedBuyerId ? { buyerId: scopedBuyerId } : {}),
    };
    const take = FILTER_OPTIONS_CAP;

    const [campaigns, adsets, ads] = await Promise.all([
      this.prisma.client.groupBy({
        by: ['campaignName'],
        where: { ...base, campaignName: { not: null } },
        orderBy: { campaignName: 'asc' },
        take,
      }),
      this.prisma.client.groupBy({
        by: ['adsetName'],
        where: { ...base, adsetName: { not: null } },
        orderBy: { adsetName: 'asc' },
        take,
      }),
      this.prisma.client.groupBy({
        by: ['adName'],
        where: { ...base, adName: { not: null } },
        orderBy: { adName: 'asc' },
        take,
      }),
    ]);

    // Баеры для фильтра (2026-10-21: раньше фронт брал весь /team, и в списке были владелец,
    // админы и операторы). Теперь — действующие сотрудники с ролью BUYER плюс любой, кто реально
    // записан баером у клиентов этого проекта (удалённый баер, админ по своей ссылке), чтобы
    // таких клиентов тоже можно было отфильтровать. Удалённые помечаются isDeleted.
    const project = await this.prisma.project.findUniqueOrThrow({ where: { id: projectId }, select: { companyId: true } });
    const usedBuyerIds = (
      await this.prisma.client.groupBy({ by: ['buyerId'], where: { ...base, buyerId: { not: null } } })
    ).map((r) => r.buyerId as string);
    const buyerUsers = await this.prisma.user.findMany({
      where: scopedBuyerId
        ? { id: scopedBuyerId, companyId: project.companyId }
        : { companyId: project.companyId, OR: [{ role: UserRole.BUYER, deletedAt: null }, { id: { in: usedBuyerIds } }] },
      select: { id: true, firstName: true, lastName: true, role: true, deletedAt: true },
    });
    const buyers = buyerUsers
      .map((u) => ({ id: u.id, name: formatUserName(u), role: u.role, isDeleted: !!u.deletedAt }))
      .sort((a, b) => Number(a.isDeleted) - Number(b.isDeleted) || a.name.localeCompare(b.name, 'ru'));

    return {
      buyers,
      campaignNames: campaigns.map((r) => r.campaignName).filter((v): v is string => !!v),
      adsetNames: adsets.map((r) => r.adsetName).filter((v): v is string => !!v),
      adNames: ads.map((r) => r.adName).filter((v): v is string => !!v),
    };
  }

  // Сводка по выбранным в списке клиентам (запрос пользователя 2026-10-21): тот же фильтр и та
  // же видимость, что у findMany, поэтому цифры всегда про то, что видно в таблице. Статусы —
  // те же, что в колонках «Статус» и «Бот». Покупки — за всё время этих клиентов (как колонка
  // «Сумма» в строке): ФД — клиенты хотя бы с одной покупкой, РД — все покупки сверх первой.
  async getListSummary(projectId: string, filters: ClientFiltersDto, scopedBuyerId?: string) {
    let period: { since: Date; until: Date } | undefined;
    if (filters.period) {
      const project = await this.prisma.project.findUniqueOrThrow({ where: { id: projectId }, select: { timezone: true } });
      period = await resolveStatsPeriod(this.prisma, project.timezone, filters);
    }
    const where = this.buildClientFilterWhere(projectId, filters, scopedBuyerId, period);
    const count = (extra: Prisma.ClientWhereInput) => this.prisma.client.count({ where: { AND: [where, extra] } });

    const [total, subscribed, unsubscribed, external, dialogues, botActive, botBlocked, botNever, fd, sums] = await Promise.all([
      this.prisma.client.count({ where }),
      count({ subscribedAt: { not: null }, unsubscribedAt: null }),
      count({ subscribedAt: { not: null }, unsubscribedAt: { not: null } }),
      count({ subscribedAt: null }),
      count({ firstDialogueAt: { not: null } }),
      count({ botActivatedAt: { not: null }, isBotActive: true }),
      count({ botActivatedAt: { not: null }, isBotActive: false }),
      count({ botActivatedAt: null }),
      count({ purchasesCount: { gte: 1 } }),
      this.prisma.client.aggregate({ where, _sum: { purchasesCount: true, totalSpent: true } }),
    ]);
    const purchases = sums._sum.purchasesCount ?? 0;
    return {
      total,
      subscribed,
      unsubscribed,
      external,
      dialogues,
      bot: { active: botActive, blocked: botBlocked, notActivated: botNever },
      fd,
      rd: Math.max(purchases - fd, 0),
      revenue: Number(sums._sum.totalSpent ?? 0),
    };
  }

  async findMany(
    projectId: string,
    filters: ClientFiltersDto,
    companyId: string,
    canViewCrossProject: boolean,
    scopedBuyerId?: string,
    canViewTrafficSource = true,
  ) {
    // Период (запрос пользователя 2026-08-18) — тот же resolveStatsPeriod, что и на странице
    // проекта (часовой пояс проекта, календарно выровненные границы) — резолвится здесь, а не
    // внутри buildClientFilterWhere, чтобы тот остался синхронным (единственный вызывающий).
    let period: { since: Date; until: Date } | undefined;
    if (filters.period) {
      const project = await this.prisma.project.findUniqueOrThrow({ where: { id: projectId }, select: { timezone: true } });
      period = await resolveStatsPeriod(this.prisma, project.timezone, filters);
    }
    const where = this.buildClientFilterWhere(projectId, filters, scopedBuyerId, period);

    let orderBy: Prisma.ClientOrderByWithRelationInput = { createdAt: 'desc' };
    if (filters.sortBy === 'totalSpent') orderBy = { totalSpent: 'desc' };
    if (filters.sortBy === 'lastActive') orderBy = { lastActiveAt: 'desc' };
    if (filters.sortBy === 'purchases') orderBy = { purchasesCount: 'desc' };

    const page = filters.page || 1;
    const limit = Math.min(filters.limit || 50, 200);

    const [items, total] = await Promise.all([
      this.prisma.client.findMany({
        where,
        orderBy,
        skip: (page - 1) * limit,
        take: limit,
        include: { _count: { select: { purchases: true } } },
      }),
      this.prisma.client.count({ where }),
    ]);

    const tgUserIds = items.map((c) => c.tgUserId).filter((id): id is string => id !== null);
    const overlapMap = await this.repository.getCrossProjectOverlap(companyId, projectId, tgUserIds);

    // fbclid/ttclid (запрос пользователя 2026-08-18: колонка "Источник" в списке, "везде кроме
    // аккаунта оператора") — до этого момента весь бандл рекламной атрибуции (fbclid/ttclid,
    // buyerId, pixelId, campaign*/ad*, utm*) уходил в JSON нефильтрованным для ЛЮБОЙ роли, т.к.
    // this.prisma.client.findMany выше не использует select — единственное, что уже скрывалось
    // от Operator, было на отдельном эндпоинте деталей одного клиента (getClientDetail,
    // canViewTrafficSource). Раз мы теперь показываем производную от этих двух полей колонку в
    // списке, стрипаем именно их здесь же — тот же принцип, что и getClientDetail, но не трогаем
    // остальные ad-attribution поля (buyerId и т.д.) — они не показаны ни в одной колонке списка
    // ни для одной роли, отдельная тема, не по этому запросу.
    const enrichedItems = items.map((client) => ({
      ...client,
      ...(canViewTrafficSource ? {} : { fbclid: null, ttclid: null, scclid: null }),
      crossProjectOverlap: this.buildCrossProjectOverlapField(client.tgUserId, overlapMap, canViewCrossProject),
    }));

    return { items: enrichedItems, total, page, limit, totalPages: Math.ceil(total / limit) };
  }

  private buildCrossProjectOverlapField(
    tgUserId: string | null,
    overlapMap: Map<string, CrossProjectOverlapMatch[]>,
    canViewCrossProject: boolean,
  ) {
    if (!tgUserId) return null;
    const matches = overlapMap.get(tgUserId);
    if (!matches || matches.length === 0) return null;

    if (canViewCrossProject) {
      return { visible: true as const, projects: matches };
    }

    // Без права — только факт + было ли где-то диалог и самая свежая дата, без имён проектов.
    const withDialogue = matches.filter((m) => m.hasDialogue);
    const latestDialogueAt = withDialogue.length
      ? withDialogue.reduce((latest, m) => (!latest || m.dialogueAt! > latest ? m.dialogueAt! : latest), null as Date | null)
      : null;
    return { visible: false as const, hasDialogue: withDialogue.length > 0, dialogueAt: latestDialogueAt };
  }

  // Сколько клиентов реально получат пуш (подписаны + бот не заблокирован)
  async countPushAudience(projectId: string, filters: PushFilterDto): Promise<number> {
    return this.prisma.client.count({ where: this.buildPushFilterWhere(projectId, filters) });
  }

  // Сколько клиентов попадает в сегмент вообще, без требования isSubscribed/isBotActive —
  // используется PushesService для пары audienceTotal/audienceReachable на Push (шаг 1.8)
  async countAudienceTotal(projectId: string, filters: PushFilterDto): Promise<number> {
    return this.prisma.client.count({ where: this.buildPushFilterWhere(projectId, filters, { reachableOnly: false }) });
  }

  // Курсорная выдача аудитории чанками — чтобы воркер рассылки (1.8) не грузил
  // в память сразу всю базу клиентов на крупных проектах
  async *getClientsForPushInChunks(
    projectId: string,
    filters: PushFilterDto,
    chunkSize = 200,
  ): AsyncGenerator<Client[]> {
    const where = this.buildPushFilterWhere(projectId, filters);
    let cursor: string | undefined;

    while (true) {
      const chunk = await this.prisma.client.findMany({
        where,
        orderBy: { id: 'asc' },
        take: chunkSize,
        ...(cursor ? { skip: 1, cursor: { id: cursor } } : {}),
      });

      if (chunk.length === 0) return;
      yield chunk;
      cursor = chunk[chunk.length - 1].id;
      if (chunk.length < chunkSize) return;
    }
  }

  // CSV для Facebook Custom Audience (Lookalike)
  async exportForLookalike(projectId: string, onlyBuyers: boolean, scopedBuyerId?: string): Promise<string> {
    const clients = await this.repository.getClientsForLookalikeExport(projectId, onlyBuyers, scopedBuyerId);

    const headers = ['email', 'phone', 'country'];
    const rows = clients.map((c) => [c.email || '', c.waPhone || c.phone || '', c.country || '']);

    return [headers.join(','), ...rows.map((r) => r.map((v) => `"${v}"`).join(','))].join('\n');
  }

  // Полный экспорт списка клиентов (запрос пользователя 2026-09-08: "список клиентов со всеми
  // данными") — в отличие от exportForLookalike выше (3 поля под Facebook Custom Audience), тут
  // весь набор полей карточки клиента + человекочитаемые имена баера/пикселя/лендинга вместо
  // голых id (сырые id не несут смысла в выгруженной таблице). Принимает ТЕ ЖЕ фильтры
  // (ClientFiltersDto), что и findMany, — экспорт всегда отражает ровно то, что сейчас отфильтровано
  // на странице, а не "экспортировать вообще всё". canViewTrafficSource — тот же критерий, что и
  // в findMany (Operator не видит рекламную атрибуцию) — здесь применяется куда к большему числу
  // полей, чем в findMany (там прятались только fbclid/ttclid, поскольку остальные ad-атрибуции
  // не показывались ни в одной колонке списка вообще; здесь показываются все).
  async exportClientsCsv(
    projectId: string,
    filters: ClientFiltersDto,
    scopedBuyerId: string | undefined,
    canViewTrafficSource: boolean,
  ): Promise<string> {
    let period: { since: Date; until: Date } | undefined;
    if (filters.period) {
      const project = await this.prisma.project.findUniqueOrThrow({ where: { id: projectId }, select: { timezone: true } });
      period = await resolveStatsPeriod(this.prisma, project.timezone, filters);
    }
    const where = this.buildClientFilterWhere(projectId, filters, scopedBuyerId, period);

    // Защитный потолок, а не реальный лимит бизнес-логики — проект с реальными десятками тысяч
    // клиентов не должен уронить процесс одним запросом на экспорт.
    const EXPORT_ROW_CAP = 50_000;
    const clients = await this.prisma.client.findMany({ where, orderBy: { createdAt: 'desc' }, take: EXPORT_ROW_CAP });

    const buyerIds = [...new Set(clients.map((c) => c.buyerId).filter((v): v is string => !!v))];
    const pixelIds = [...new Set(clients.map((c) => c.pixelId).filter((v): v is string => !!v))];
    const landingIds = [...new Set(clients.map((c) => c.landingId).filter((v): v is string => !!v))];
    const [buyers, pixels, landings] = await Promise.all([
      buyerIds.length
        ? this.prisma.user.findMany({ where: { id: { in: buyerIds } }, select: { id: true, firstName: true, lastName: true } })
        : ([] as { id: string; firstName: string; lastName: string | null }[]),
      pixelIds.length
        ? this.prisma.trackingPixel.findMany({ where: { id: { in: pixelIds } }, select: { id: true, label: true, platform: true } })
        : ([] as { id: string; label: string | null; platform: string }[]),
      landingIds.length
        ? this.prisma.landing.findMany({ where: { id: { in: landingIds } }, select: { id: true, name: true } })
        : ([] as { id: string; name: string }[]),
    ]);
    const buyerNameMap = new Map<string, string>(buyers.map((b): [string, string] => [b.id, formatUserName(b)]));
    const pixelNameMap = new Map<string, string>(pixels.map((p): [string, string] => [p.id, p.label || p.platform]));
    const landingNameMap = new Map<string, string>(landings.map((l): [string, string] => [l.id, l.name]));

    const headers = [
      'ID', 'Имя', 'Username', 'Telegram User ID', 'Телефон (WhatsApp)', 'Instagram', 'Email',
      'Канал', 'Страна', 'Город', 'Подписан', 'Бот активен', 'Есть покупка', 'Сумма покупок',
      'Кол-во покупок', 'Дата создания', 'Дата подписки', 'Дата отписки', 'Первый диалог',
      'Источник диалога', 'Лендинг', 'Баер', 'Пиксель', 'Кампания', 'Объявление', 'Группа объявлений',
      'UTM Source', 'UTM Medium', 'UTM Campaign', 'UTM Content', 'UTM Term', 'fbclid', 'ttclid', 'ScCid (Snapchat)',
    ];

    const rows: Array<Array<string | number | boolean | null | undefined>> = clients.map((c) => [
      c.id,
      [c.tgFirstName, c.tgLastName].filter(Boolean).join(' ') || c.waName || '',
      c.tgUsername || c.igUsername || '',
      c.tgUserId || '',
      c.waPhone || c.phone || '',
      c.igUsername || '',
      c.email || '',
      c.channelType || '',
      c.country || '',
      c.city || '',
      c.isSubscribed ? 'да' : 'нет',
      c.isBotActive ? 'да' : 'нет',
      c.hasPurchase ? 'да' : 'нет',
      Number(c.totalSpent ?? 0),
      c.purchasesCount ?? 0,
      c.createdAt.toISOString(),
      c.subscribedAt ? c.subscribedAt.toISOString() : '',
      c.unsubscribedAt ? c.unsubscribedAt.toISOString() : '',
      c.firstDialogueAt ? c.firstDialogueAt.toISOString() : '',
      c.dialogueSource || '',
      c.landingId ? landingNameMap.get(c.landingId) || c.landingId : '',
      canViewTrafficSource ? (c.buyerId ? buyerNameMap.get(c.buyerId) || c.buyerId : '') : '',
      canViewTrafficSource ? (c.pixelId ? pixelNameMap.get(c.pixelId) || c.pixelId : '') : '',
      canViewTrafficSource ? c.campaignName || c.campaignId || '' : '',
      canViewTrafficSource ? c.adName || c.adId || '' : '',
      canViewTrafficSource ? c.adsetName || c.adsetId || '' : '',
      canViewTrafficSource ? c.utmSource || '' : '',
      canViewTrafficSource ? c.utmMedium || '' : '',
      canViewTrafficSource ? c.utmCampaign || '' : '',
      canViewTrafficSource ? c.utmContent || '' : '',
      canViewTrafficSource ? c.utmTerm || '' : '',
      canViewTrafficSource ? c.fbclid || '' : '',
      canViewTrafficSource ? c.ttclid || '' : '',
      canViewTrafficSource ? c.scclid || '' : '',
    ]);

    return withUtf8Bom(buildCsv(headers, rows));
  }

  // GDPR-удаление: помимо deletedAt, реально стираем PII (иначе это не "удаление",
  // а просто скрытие строки из выдачи) — дока этот нюанс не уточняла, но soft-delete
  // без скрабинга персональных данных не соответствует смыслу GDPR-запроса на удаление
  async softDelete(id: string, companyId: string): Promise<void> {
    await this.findOne(id, companyId);

    await this.prisma.client.update({
      where: { id },
      data: {
        deletedAt: new Date(),
        isSubscribed: false,
        tgUsername: null,
        tgFirstName: null,
        tgLastName: null,
        tgPhotoUrl: null,
        waName: null,
        igUsername: null,
        email: null,
        phone: null,
        ipAddress: null,
        userAgent: null,
      },
    });
  }

  // clientId уже проверен контроллером через findOne(id, companyId) перед вызовом —
  // TrackingEvent/PushLog не входят в modelsWithCompany (нет колонки companyId),
  // поэтому сами по себе не были бы изолированы по тенанту без этой проверки выше.
  async findEvents(clientId: string) {
    return this.prisma.trackingEvent.findMany({ where: { clientId }, orderBy: { createdAt: 'desc' } });
  }

  async findPushLogs(clientId: string) {
    return this.prisma.pushLog.findMany({
      where: { clientId },
      include: { push: { select: { id: true, name: true, status: true, sentAt: true } } },
    });
  }

  // scopedBuyerId (запрос пользователя 2026-08-03, "только свои клиенты") — жёстко перекрывает
  // любой buyerId, который мог прислать сам мульти-select-фильтр выше: скоуп-баер не может
  // обойти собственное ограничение, выбрав в фильтре кого-то другого.
  private buildClientFilterWhere(
    projectId: string,
    filters: ClientFiltersDto,
    scopedBuyerId?: string,
    period?: { since: Date; until: Date },
  ): Prisma.ClientWhereInput {
    const where: Prisma.ClientWhereInput = { projectId, deletedAt: null };

    if (period) where.createdAt = { gte: period.since, lt: period.until };

    // Источник трафика — fbclid/ttclid (запрос пользователя 2026-08-18), см. комментарий у поля
    // в client-filters.dto.ts на предмет того, почему не через TrackingPixel.platform.
    if (filters.adSource === 'FACEBOOK') where.fbclid = { not: null };
    else if (filters.adSource === 'TIKTOK') where.ttclid = { not: null };
    else if (filters.adSource === 'SNAPCHAT') where.scclid = { not: null };

    if (filters.channelType?.length) where.channelType = { in: filters.channelType };
    if (typeof filters.hasPurchase === 'boolean') where.hasPurchase = filters.hasPurchase;
    if (typeof filters.hasDialogue === 'boolean') where.firstDialogueAt = filters.hasDialogue ? { not: null } : null;
    if (typeof filters.botActivated === 'boolean') where.botActivatedAt = filters.botActivated ? { not: null } : null;
    if (typeof filters.isBotActive === 'boolean') where.isBotActive = filters.isBotActive;
    if (typeof filters.isSubscribed === 'boolean') where.isSubscribed = filters.isSubscribed;
    if (filters.country?.length) where.country = { in: filters.country };
    if (filters.utmSource) where.utmSource = filters.utmSource;
    if (filters.utmMedium) where.utmMedium = filters.utmMedium;
    if (filters.utmCampaign) where.utmCampaign = filters.utmCampaign;
    if (filters.utmContent) where.utmContent = filters.utmContent;
    if (filters.landingId) where.landingId = filters.landingId;
    // Фильтры по рекламным данным (запрос пользователя 2026-07-24: "в фильтры добавь все эти
    // варианты фильтрации" — баер/пиксель/кампания/объявление, те же поля, что теперь
    // показываются в карточке клиента, см. ClientsService.getClientDetail). Баер/пиксель —
    // точное совпадение по id (реальный выпадающий список в UI, id известен заранее); кампания/
    // объявление/группа объявлений — поиск по НАЗВАНИЮ (contains, без учёта регистра), не по
    // внутреннему id рекламной площадки, который пользователь не знает и не вводит вручную.
    // Мульти-выбор (запрос пользователя 2026-08-03) — buyerId/pixelId теперь массивы. where.AND
    // (не where.OR напрямую) для "баер+без баера" вместе — ниже filters.search безусловно
    // присваивает where.OR, который затёр бы OR отсюда, если бы использовали то же поле.
    if (filters.pixelId?.length) where.pixelId = { in: filters.pixelId };
    if (filters.buyerId?.length) {
      const ids = filters.buyerId.filter((v) => v !== 'none');
      const includeNone = filters.buyerId.includes('none');
      if (includeNone && ids.length) {
        where.AND = [{ OR: [{ buyerId: { in: ids } }, { buyerId: null }] }];
      } else if (includeNone) {
        where.buyerId = null;
      } else {
        where.buyerId = { in: ids };
      }
    }
    // Точное совпадение, а не contains (с 2026-10-02 значение выбирается из выпадающего списка
    // реально встречающихся названий, а не вводится руками) — при подстрочном поиске выбор
    // кампании "Promo" молча прихватывал бы ещё и "Promo 2", а префиксы у названий кампаний/
    // объявлений в рекламных кабинетах совпадают постоянно.
    if (filters.campaignName) where.campaignName = filters.campaignName;
    if (filters.adName) where.adName = filters.adName;
    if (filters.adsetName) where.adsetName = filters.adsetName;
    if (filters.siteSourceName) where.siteSourceName = filters.siteSourceName;

    if (filters.minSpent !== undefined || filters.maxSpent !== undefined) {
      where.totalSpent = {
        ...(filters.minSpent !== undefined ? { gte: filters.minSpent } : {}),
        ...(filters.maxSpent !== undefined ? { lte: filters.maxSpent } : {}),
      };
    }

    if (filters.subscribedFrom || filters.subscribedTo) {
      where.subscribedAt = {
        ...(filters.subscribedFrom ? { gte: new Date(filters.subscribedFrom) } : {}),
        ...(filters.subscribedTo ? { lte: new Date(filters.subscribedTo) } : {}),
      };
    } else {
      // "ours" по умолчанию — список клиентов не должен вперемешку показывать холодные
      // контакты, которые просто написали в личку/боту мимо нашей ссылки/лендинга (баг-репорт
      // пользователя 2026-07-17, см. ClientsService.recordInboundMessage/findOrCreate — такие
      // Client создаются с subscribedAt: null). Они не теряются — origin=external показывает
      // именно их, отдельно, не влияя на этот дефолтный вид/статистику.
      const origin = filters.origin ?? 'ours';
      if (origin === 'ours') where.subscribedAt = { not: null };
      else if (origin === 'external') where.subscribedAt = null;
    }

    if (filters.search) {
      where.OR = [
        { tgUsername: { contains: filters.search, mode: 'insensitive' } },
        { tgFirstName: { contains: filters.search, mode: 'insensitive' } },
        { tgLastName: { contains: filters.search, mode: 'insensitive' } },
        { waPhone: { contains: filters.search } },
        { email: { contains: filters.search, mode: 'insensitive' } },
        { waName: { contains: filters.search, mode: 'insensitive' } },
        // tgUserId (запрос пользователя 2026-07-30: "поиск по имени, user_id, username итд" —
        // раньше отсутствовал вообще, хотя это единственное реально уникальное и надёжное
        // поле для Telegram-клиента, как раз то, по чему пересечение аудиторий сопоставляет
        // клиентов между проектами). Числовая строка, contains без mode — регистронезависимость
        // тут не нужна и не имеет смысла для цифр.
        { tgUserId: { contains: filters.search } },
      ];
    }

    if (scopedBuyerId) where.buyerId = scopedBuyerId;

    return where;
  }

  private buildPushFilterWhere(
    projectId: string,
    filters: PushFilterDto,
    opts: { reachableOnly?: boolean } = { reachableOnly: true },
  ): Prisma.ClientWhereInput {
    const where: Prisma.ClientWhereInput = { projectId, deletedAt: null };
    // "Доступен для пуша" — два независимых условия:
    // 1. isBotActive: true — бот технически может доставить (снимается только на реальный
    //    403 от Telegram, см. markBotBlocked), а НЕ isSubscribed — отписка от канала
    //    (markUnsubscribed) не отзывает у бота возможность личных сообщений (баг-репорт
    //    пользователя 2026-07-17: "mrphsx отписался, но бот у него всё ещё активен" — раньше
    //    isSubscribed тоже требовался и ошибочно исключал отписавшихся).
    // 2. subscribedAt: not null ИЛИ botActivatedAt: not null — но isBotActive один
    //    НЕДОСТАТОЧЕН: он по умолчанию true у вообще любого Client с момента создания (флип
    //    в false только при 403), в т.ч. у "холодных" контактов, у которых с ботом никогда
    //    не было чата вообще (попытка отправки упадёт с "chat not found"). subscribedAt
    //    устанавливается ТОЛЬКО настоящим событием подписки (см.
    //    feedback_cold_contact_subscribe_bug) и НЕ сбрасывается при отписке — надёжный
    //    "точно был нашим реальным клиентом" маркер, независимый от isSubscribed: mrphsx
    //    (subscribedAt задан, isSubscribed:false) проходит.
    //    botActivatedAt добавлен отдельно (запрос пользователя 2026-07-17: "пользователь
    //    который не активировал бота пишет что он его заблокировал... показывай доступными
    //    для пушей, так как другие не могут получить рассылку") — реальный человек, который
    //    хоть раз написал БОТУ (не личному MTProto-аккаунту — см. ClientsService.
    //    recordInboundMessage, viaBot), точно может получить сообщение, даже если он никогда
    //    не был подписан ни на один канал (subscribedAt: null). НЕ используем firstDialogueAt
    //    здесь — оно общее на бота И личный аккаунт, и второй раунд этого же бага (массовые
    //    "chat not found") случился именно из-за того, что firstDialogueAt мог прийти
    //    исключительно от личного аккаунта, с которым у бота никогда не было чата.
    //
    // Баг-репорт пользователя 2026-08-05 ("По фильтру" на странице создания рассылки показывал
    // "очень много клиентов... беруться все клиенты, нужно выбирать только из тех что пришли с
    // нашей платформы") — условие 2 (subscribedAt/botActivatedAt) раньше было завязано на тот же
    // `if (reachableOnly !== false)`, что и isBotActive, поэтому countAudienceTotal
    // (reachableOnly:false, "По фильтру") вообще не фильтровал по нему и включал холодных
    // внешних контактов (никогда не подписывались и не писали боту — subscribedAt И
    // botActivatedAt оба null). Это два независимых условия: "принадлежит нашей воронке"
    // (subscribedAt/botActivatedAt) — всегда обязательно; "технически доступен прямо сейчас"
    // (isBotActive) — только для reachableOnly.
    where.OR = [{ subscribedAt: { not: null } }, { botActivatedAt: { not: null } }];
    if (opts.reachableOnly !== false) {
      where.isBotActive = true;
    }

    if (filters.channelTypes?.length) where.channelType = { in: filters.channelTypes };
    if (typeof filters.hasPurchase === 'boolean') where.hasPurchase = filters.hasPurchase;
    if (filters.countries?.length) where.country = { in: filters.countries };
    if (filters.minSpent !== undefined) where.totalSpent = { gte: filters.minSpent };

    if (filters.subscribedFrom || filters.subscribedTo) {
      where.subscribedAt = {
        ...(filters.subscribedFrom ? { gte: new Date(filters.subscribedFrom) } : {}),
        ...(filters.subscribedTo ? { lte: new Date(filters.subscribedTo) } : {}),
      };
    }

    if (filters.inactiveDaysMin !== undefined) {
      where.lastActiveAt = { lte: new Date(Date.now() - filters.inactiveDaysMin * 24 * 60 * 60 * 1000) };
    }

    return where;
  }

  // ip-api.com: бесплатно до 1000 запросов/мин, без ключа. Глобальный fetch (Node 20+)
  // вместо отдельной axios-зависимости — она не была установлена и не нужна для одного вызова.
  private async getGeoByIp(ip: string): Promise<{ country?: string; city?: string; countryCode?: string }> {
    if (['127.0.0.1', '::1', 'localhost'].includes(ip) || ip.startsWith('192.168') || ip.startsWith('10.')) {
      return {};
    }

    try {
      // countryCode добавлен в запрос (запрос пользователя 2026-07-29) — ip-api.com отдаёт его
      // тем же вызовом бесплатно, отдельного поля раньше просто не запрашивали. country
      // (полное название) остаётся как есть для отображения в UI, countryCode — для Facebook
      // Advanced Matching (см. Client.countryCode в schema.prisma).
      const response = await fetch(`http://ip-api.com/json/${ip}?fields=country,countryCode,city,status`, {
        signal: AbortSignal.timeout(2000),
      });
      const json = (await response.json()) as { status: string; country?: string; countryCode?: string; city?: string };
      if (json.status === 'success') {
        return { country: json.country, city: json.city, countryCode: json.countryCode };
      }
    } catch (error) {
      this.logger.warn(`Geo IP lookup failed for ${ip}: ${(error as Error).message}`);
    }
    return {};
  }

  // Баг найден 2026-07-25 (запрос пользователя: "человек отписался с канала и я удалил его с
  // gdpr списка клиентов, он потом по рекламе тестовой подписался еще раз но не появился еще
  // раз в списке клиентов") — без deletedAt: null здесь findOrCreate находил и обновлял ТУ ЖЕ
  // GDPR-удалённую строку (softDelete НЕ трогает tgUserId/waPhone/igUserId, только PII-поля —
  // см. комментарий у softDelete выше), молча дописывая новые данные подписки на строку,
  // навсегда скрытую из выдачи (deletedAt так и оставался задан). Со стороны CRM это выглядело
  // так, будто повторная подписка вообще не зарегистрировалась. sibling-метод findByTgId уже
  // фильтровал deletedAt: null — расхождение между двумя путями поиска и было причиной.
  private buildIdentityWhere(
    projectId: string,
    data: Pick<FindOrCreateClientInput, 'tgUserId' | 'waPhone' | 'igUserId' | 'visitorId' | 'externalId' | 'phone' | 'email'>,
  ) {
    if (data.tgUserId) return { projectId, tgUserId: data.tgUserId, deletedAt: null };
    if (data.waPhone) return { projectId, waPhone: data.waPhone, deletedAt: null };
    if (data.igUserId) return { projectId, igUserId: data.igUserId, deletedAt: null };
    // visitorId — последняя по приоритету (ChannelType.WEBSITE, запрос пользователя 2026-09-03):
    // все существующие вызывающие (Telegram/WhatsApp/Instagram провайдеры) всегда передают одно
    // из полей выше, поэтому эта ветка для них никогда не проверяется.
    if (data.visitorId) return { projectId, visitorId: data.visitorId, deletedAt: null };
    // Лиды из единого API без мессенджера (2026-11-05): внешний ID, иначе телефон, иначе email.
    if (data.externalId) return { projectId, externalId: data.externalId, deletedAt: null };
    if (data.phone) return { projectId, phone: data.phone, deletedAt: null };
    if (data.email) return { projectId, email: data.email, deletedAt: null };
    throw new Error('findOrCreate requires at least one channel identity (tgUserId/waPhone/igUserId/visitorId)');
  }
}
