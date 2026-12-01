import type { ReactionTypeEmoji } from 'grammy/types';
import { InjectQueue } from '@nestjs/bull';
import { Injectable, Logger, NotFoundException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { BotScenario, BotScenarioTrigger, Channel, Client } from '@prisma/client';
import { Queue } from 'bull';
import { Api, Bot, Context, GrammyError, InputFile } from 'grammy';
import { ClientLimitReachedException, ClientsService } from '../../clients/clients.service';
import { PurchasesService } from '../../clients/purchases.service';
import { TrackingService } from '../../tracking/tracking.service';
import { PrismaService } from '../../../prisma/prisma.service';
import { RedisService } from '../../../redis/redis.service';
import { ChannelProvider, SendMessageOptions, SendMessageResult, UserStatus } from './channel.provider.interface';
import { ApproveJoinRequestJob } from '../join-request-approval.processor';
import { BotScenarioEngineService } from '../bot-scenario-engine.service';
import { VideoProcessingService } from '../video-processing.service';
import { extractInviteHash } from '../telegram-link.util';
import { BOT_LINK_UTM_SOURCE, parseBotLinkStart } from '../bot-link.util';
import { ChatStoreService } from '../../chat/chat-store.service';
import { FunnelConfigService } from '../../funnel/funnel-config.service';
import { MAX_PURCHASE_AMOUNT_USD } from '../../../common/purchase-amount.const';
import {
  ClientIdentifier,
  looksLikeAmountInput,
  looksLikeUserIdInsteadOfAmount,
  parseClientIdentifier,
  parseUsdAmount,
} from '../manager-input.util';

// Форма JSON, кэшируемого LandingRendererService.injectTrackingScripts под
// landing-visit-attribution:<landingId> (см. getCachedLandingAttribution ниже) — buyerRef, не
// buyerId, т.к. это сырое имя семантического ключа рекламных макросов до маппинга на
// FindOrCreateClientInput.buyerId.
interface CachedLandingAttribution {
  fbclid?: string | null;
  ttclid?: string | null;
  scclid?: string | null;
  // Запрос пользователя 2026-07-29 (сверка с реальным примером конкурента) — были доступны в
  // LandingRendererService.trackingData всё это время, просто не копировались в этот кэш (баг),
  // из-за чего PRIVATE_CHANNEL_REQUEST-подписчики уходили в Facebook почти без user_data. fbp
  // отдельно — cookie ставится клиентским JS уже после рендера страницы, добавляется через
  // TrackingController.tgRedirect (см. getCachedLandingAttribution ниже, merge при клике).
  ip?: string | null;
  userAgent?: string | null;
  countryCode?: string | null;
  fbp?: string | null;
  utmSource?: string | null;
  utmMedium?: string | null;
  utmCampaign?: string | null;
  utmContent?: string | null;
  pixelId?: string | null;
  adId?: string | null;
  adName?: string | null;
  adsetId?: string | null;
  adsetName?: string | null;
  campaignId?: string | null;
  campaignName?: string | null;
  placement?: string | null;
  siteSourceName?: string | null;
  buyerRef?: string | null;
  // Запрос пользователя 2026-08-20 — тот же мост, что и остальные поля выше, для PRIVATE_
  // CHANNEL_REQUEST (см. LandingRendererService.injectTrackingScripts).
  abTestGroupId?: string | null;
  // landingId — только у одноразовых per-visit invite-ссылок (см. createOneTimeInviteLink/
  // ONE_TIME_INVITE_PREFIX ниже, запрос пользователя 2026-08-31): у shared-очереди
  // landing-visit-attribution:<landingId> landingId уже есть в самом ключе, здесь же ключ один
  // на всю ссылку без привязки к лендингу заранее, поэтому landingId кладётся прямо в payload.
  landingId?: string | null;
  // Ключ переиспользования ссылки визита (см. VISIT_INVITE_REUSE_TTL_SECONDS) — удаляется вместе с
  // самой атрибуцией, когда по ссылке пришла заявка: использованная ссылка отзывается, и
  // следующее нажатие должно получить новую.
  visitInviteKey?: string | null;
}

// Персональная invite-ссылка НА КОНКРЕТНЫЙ ВИЗИТ, не на лендинг целиком (запрос пользователя
// 2026-08-31: "у конкурентов под каждого подписчика своя invite-ссылка, это решает проблему с
// очередью") — устраняет саму причину неточности FIFO/lookahead-очереди landing-visit-
// attribution:<landingId> (см. ATTRIBUTION_LOOKAHEAD выше): вместо того чтобы угадывать, какой
// из НЕСКОЛЬКИХ визитов на общую ссылку лендинга соответствует этой заявке на вступление, каждый
// визит (при реальном клике/авто-редиректе на /tg-redirect, не на каждый показ страницы —
// внешний Telegram API-вызов не место в горячем пути рендера, тот же принцип, что и у
// createLandingInviteLink ниже) получает СОБСТВЕННУЮ одноразовую invite-ссылку с уже готовой,
// точно своей атрибуцией — Telegram присылает эту же ссылку обратно в chat_join_request, точное
// совпадение по ключу, без всякого приближения. member_limit НЕЛЬЗЯ указывать вместе с
// creates_join_request:true (ограничение Bot API, проверено) — вместо этого только expire_date
// на случай, если посетитель так и не завершит вступление, плюс явный revokeChatInviteLink после
// использования в handleJoinRequest (не критично для корректности — Redis-ключ одноразовый сам
// по себе, — но не даёт списку invite-ссылок канала расти бесконечно).
const ONE_TIME_INVITE_TTL_SECONDS = 24 * 60 * 60; // как START_CODE_TTL_SECONDS — контаминации между разными людьми здесь в принципе не может быть, длинный TTL безопасен

function oneTimeInviteRedisKey(hash: string): string {
  return `landing-visit-link:${hash}`;
}

// Одна персональная ссылка на визит (запрос пользователя 2026-09-19): повторное нажатие того же
// посетителя (тот же start:<code>) получает уже созданную ссылку, а не новую. Около 20% переходов —
// повторные нажатия; каждое раньше тратило вызов createChatInviteLink, а Telegram ограничивает
// частоту этого метода (429) — и повторное нажатие, не получив ссылку, уходило на общую ссылку
// лендинга с угадыванием атрибуции через очередь. Чуть короче срока жизни самой ссылки, чтобы
// никогда не выдать уже истёкшую.
const VISIT_INVITE_REUSE_TTL_SECONDS = ONE_TIME_INVITE_TTL_SECONDS - 60 * 60;

// Повторная заявка того же человека, пока первая ждёт одобрения (см. handleJoinRequest), — окно
// поверх задержки одобрения канала.
const REPEAT_JOIN_WINDOW_MS = 10 * 60 * 1000;

// Менеджер нажал "Покупка" — бот ждёт от него сумму следующим сообщением. Ключ на пару
// канал + менеджер: у одного менеджера может быть несколько проектов с разными ботами.
const MANAGER_PURCHASE_TTL_SECONDS = 15 * 60;

interface ManagerPurchasePending {
  clientId: string;
  clientName: string;
  chatId: number;
  promptMessageId: number;
}

function managerPurchaseKey(channelId: string, managerTgUserId: number): string {
  return `mgr-purchase:${channelId}:${managerTgUserId}`;
}

const MANAGER_CARD_QUESTION = 'Что зарегистрировать?';

const MANAGER_HELP_TEXT = [
  'Чтобы зарегистрировать событие клиента, пришлите сюда одно из:',
  '• пересланное сообщение клиента',
  '• его @username или ссылку t.me/username',
  '• его Telegram ID цифрами',
  '',
  'Затем выберите «Диалог» или «Покупка». Для покупки бот попросит сумму в долларах.',
  '/cancel — отменить ввод суммы',
].join('\n');

function formatUsd(amount: number): string {
  return amount.toLocaleString('en-US', { maximumFractionDigits: 2 });
}

function clientDisplayName(client: Client): string {
  const fullName = [client.tgFirstName, client.tgLastName].filter(Boolean).join(' ');
  return fullName || (client.tgUsername ? `@${client.tgUsername}` : client.tgUserId ? `ID ${client.tgUserId}` : 'Клиент');
}

// Карточка в чате менеджера — чтобы перед нажатием кнопки было видно, тот ли это человек и что
// по нему уже записано. Без parse_mode: имена клиентов приходят как есть.
function describeClientForManager(client: Client): string {
  const lines = [`👤 ${clientDisplayName(client)}${client.tgUsername && (client.tgFirstName || client.tgLastName) ? ` (@${client.tgUsername})` : ''}`];
  if (client.tgUserId) lines.push(`ID: ${client.tgUserId}`);
  lines.push(client.firstDialogueAt ? 'Диалог: уже зарегистрирован' : 'Диалог: ещё не зарегистрирован');
  lines.push(
    client.purchasesCount > 0
      ? `Покупок: ${client.purchasesCount} на $${formatUsd(Number(client.totalSpent))}`
      : 'Покупок пока нет',
  );
  if (!client.subscribedAt) {
    lines.push('⚠️ Не подписчик канала — его покупки не входят в статистику проекта.');
  }
  return lines.join('\n');
}

function stripCardQuestion(text: string | undefined): string {
  if (!text) return '';
  return text.endsWith(`\n\n${MANAGER_CARD_QUESTION}`) ? text.slice(0, -(MANAGER_CARD_QUESTION.length + 2)) : text;
}

// file_id в Telegram долгоживущий; 7 дней с запасом покрывают любую рассылку.
const TG_FILE_ID_TTL_SECONDS = 7 * 24 * 60 * 60;

// Файл ответа из встроенного чата. kind — явный тип для голосового/кружка; без него тип
// определяется по mimetype (фото/видео/документ).
export interface ChatOutgoingFile {
  buffer: Buffer;
  filename: string;
  mimetype: string;
  kind?: 'voice' | 'video_note';
}

@Injectable()
export class TelegramProvider implements ChannelProvider {
  private readonly logger = new Logger(TelegramProvider.name);
  private bots = new Map<string, Bot>(); // channelId -> Bot instance

  constructor(
    private prisma: PrismaService,
    private redis: RedisService,
    private clientsService: ClientsService,
    private purchasesService: PurchasesService,
    private trackingService: TrackingService,
    private config: ConfigService,
    private videoProcessing: VideoProcessingService,
    // BotScenarioEngineService резолвит TelegramProvider обратно лениво через ModuleRef (см.
    // комментарий там) — здесь безопасна обычная конструкторная инъекция, цикл не замыкается,
    // потому что обратное ребро не участвует в графе Nest вообще.
    private scenarioEngine: BotScenarioEngineService,
    @InjectQueue('join-request-approval') private joinRequestQueue: Queue<ApproveJoinRequestJob>,
    private chatStore: ChatStoreService,
    private funnelConfig: FunnelConfigService,
  ) {}

  // Бот отключён от CRM (2026-11-05, «бот на внешней платформе»): забываем его экземпляр.
  forgetBot(channelId: string): void {
    this.bots.delete(channelId);
  }

  getBot(channelId: string): Bot | undefined {
    return this.bots.get(channelId);
  }

  async initialize(channel: Channel): Promise<void> {
    const mode = channel.tgMode || 'BOT_DIRECT';

    // PERSONAL_DM — не бот, а статичная ссылка на личный аккаунт: нет токена, нет
    // вебхука, нет API-вызовов вообще. Лендинг ведёт прямо на https://t.me/<username>
    // (см. LandingRendererService.buildTelegramLink) — initialize() здесь только
    // проверяет, что username указан, остальное не настраивается.
    if (mode === 'PERSONAL_DM') {
      if (!channel.tgPersonalUsername) {
        throw new Error('Укажите username личного аккаунта — без него лендинг не будет знать, куда вести');
      }
      // Вход через личку не выключает бота проекта (2026-10-24, вход выбирается в «Подключениях»):
      // если бот есть, он продолжает работать — рассылки, сценарии, чат. Без токена — как раньше.
      if (!channel.tgBotToken) return;
    }

    // Бот на внешней платформе (2026-11-05): CRM к нему не подключается — токена и вебхука нет,
    // лендинг ведёт на @username, лиды и события приходят по API. Нужен только сам @username.
    if (channel.tgBotExternal && !channel.tgBotToken) {
      if (!channel.tgBotUsername) throw new Error('Укажите @username бота — на него поведёт лендинг');
      if (mode === 'PRIVATE_CHANNEL_REQUEST') throw new Error('Для заявок в канал нужен бот, подключённый к CRM: он одобряет заявки');
      return;
    }

    if (!channel.tgBotToken) throw new Error('Bot token required');

    // Этот же бот уже подключён как бот оповещений компании (NotificationBot, 2026-09-16) —
    // setWebhook ниже молча перехватил бы его вебхук, и оповещения перестали бы приходить.
    // Ошибка здесь, а не в местах создания/правки канала: initialize() вызывается из всех путей
    // (создание, правка, переподключение, старт процесса), и tryInitialize сам покажет причину
    // в lastError канала.
    const tokenBotId = channel.tgBotToken.split(':')[0];
    const notifierClash = await this.prisma.notificationBot.findUnique({ where: { tgBotId: tokenBotId }, select: { id: true } });
    if (notifierClash) {
      throw new Error('Этот бот уже подключён для служебных оповещений компании. Для канала нужен отдельный бот из @BotFather.');
    }
    // Тот же перехват вебхука, что и выше, — бот уже работает дополнительным ботом проекта (2026-10-24).
    const extraClash = await this.prisma.projectBot.findFirst({ where: { tgBotId: tokenBotId, deletedAt: null }, select: { id: true } });
    if (extraClash) {
      throw new Error('Этот бот уже подключён как дополнительный бот проекта. Для канала нужен отдельный бот из @BotFather.');
    }

    if (mode === 'PUBLIC_CHANNEL_DIRECT' && !channel.tgChannelUsername) {
      throw new Error('Укажите публичный @username канала — без него лендинг не может вести в канал напрямую');
    }
    if ((mode === 'PRIVATE_CHANNEL_REQUEST' || mode === 'PUBLIC_CHANNEL_DIRECT') && !channel.tgChannelId) {
      throw new Error('Укажите Channel ID — для этого режима он обязателен (нужен боту для проверки прав и одобрения заявок)');
    }

    const bot = new Bot(channel.tgBotToken);

    // Правка сообщения клиентом (2026-10-26) — только в переписку CRM и дальше по цепочке не идёт:
    // фильтры команд grammY ловят и edited_message и падали бы на нём (ctx.message там пустой).
    bot.use(async (ctx, next) => {
      if (ctx.editedMessage) {
        await this.chatStore.recordEditedBotMessage(channel, ctx.editedMessage);
        return;
      }
      // Реакция лида на сообщение (2026-10-26) — тоже только в переписку CRM.
      if (ctx.messageReaction) {
        await this.chatStore.recordBotReaction(channel, ctx.messageReaction);
        return;
      }
      await next();
    });

    // Менеджеры (запрос пользователя 2026-07-21) — перехватывается ПЕРВЫМ, до любых
    // bot.command/bot.on ниже, чтобы поймать сообщение от менеджера независимо от его типа
    // (пересланное медиа без подписи не дошло бы до message:text) и не дать ему создать Client
    // /попасть в сценарии — иначе менеджер мог бы случайно получить пуш/автоворонку этого бота.
    // Быстрый выход, если у канала вообще нет менеджеров — основной путь для всех остальных.
    this.useManagerInterceptor(bot, channel);

    // Встроенный чат (запрос пользователя 2026-10-23) — каждое личное сообщение человека боту
    // пишется в переписку ДО обработчиков ниже, чтобы ответы сценария, которые они отправят,
    // легли в диалог после него. Сообщения менеджеров сюда не доходят — их перехватывает
    // middleware выше. Сбой записи не мешает обработке (recordIncomingBotMessage глотает ошибки).
    bot.use(async (ctx, next) => {
      if (ctx.message) await this.chatStore.recordIncomingBotMessage(channel, ctx.message);
      await next();
    });

    this.useManagerCallbacks(bot, channel);

    bot.on('chat_join_request', async (ctx) => {
      await this.handleJoinRequest(ctx, channel);
    });

    bot.command('start', async (ctx) => {
      await this.handleStart(ctx, channel);
    });

    bot.command('purchase', async (ctx) => {
      await this.handlePurchaseCommand(ctx, channel);
    });

    // Сценарии бота (команды + дефолт) — регистрируется ПОСЛЕ bot.command('start'/'purchase')
    // выше: grammy не идёт дальше по цепочке обработчиков, если более ранний уже сработал,
    // так что этот catch-all в принципе не увидит апдейты, уже перехваченные /start и
    // /purchase — исключать их вручную не нужно. Любой другой текст, начинающийся с "/",
    // ищется как пользовательская команда (BotScenario.triggerType=COMMAND); всё остальное —
    // дефолтное сообщение (triggerType=DEFAULT), если оно настроено.
    bot.on('message:text', async (ctx) => {
      await this.handleIncomingText(ctx, channel);
    });

    // chat_member — статус ДРУГОГО участника (не бота) в чате. Срабатывает для обычного
    // вступления в публичный канал/группу, где approval не требуется (в отличие от
    // chat_join_request, который шлётся только если у канала включено "Запрашивать вступление").
    // Требует, чтобы бот был администратором, И явного allowed_updates при setWebhook —
    // по умолчанию Telegram chat_member не присылает вообще (см. ниже).
    bot.on('chat_member', async (ctx) => {
      await this.handleChatMemberUpdate(ctx, channel);
    });

    bot.on('my_chat_member', async (ctx) => {
      await this.handleMemberUpdate(ctx, channel);
    });

    bot.catch((err) => {
      this.logger.error(`Unhandled error in bot for channel ${channel.id}: ${err.message}`);
    });

    // grammy требует bot.init() (внутренний getMe(), заполняет bot.botInfo) до того,
    // как handleUpdate() сможет обрабатывать апдейты — без этого вызова вебхуки
    // в проде падали бы с "Bot not initialized" на каждом входящем апдейте,
    // даже с валидным токеном, потому что setWebhook сам init() не делает.
    await bot.init();

    // bot.init() уже знает username (через getMe()) — сохраняем его в Channel, иначе
    // tgBotUsername остаётся null навсегда и tg://-ссылка на лендинге (см.
    // ../telegram-link.util.ts) никогда не будет рабочей.
    if (bot.botInfo.username && bot.botInfo.username !== channel.tgBotUsername) {
      await this.prisma.channel.update({ where: { id: channel.id }, data: { tgBotUsername: bot.botInfo.username } });
    }

    // Проверяем СРАЗУ при подключении, что бот реально админ канала — без этого
    // approveChatJoinRequest/chat_member вебхуки молча не работают, и пользователь
    // узнаёт об этом только тогда, когда подписчики "не доходят", а не сразу при настройке.
    if (channel.tgChannelId) {
      let member: Awaited<ReturnType<typeof bot.api.getChatMember>>;
      try {
        member = await bot.api.getChatMember(channel.tgChannelId, bot.botInfo.id);
      } catch (error) {
        throw new Error(`Не удалось проверить права бота в канале: ${(error as Error).message}`);
      }
      if (!['administrator', 'creator'].includes(member.status)) {
        throw new Error('Бот не является администратором канала — добавьте его в администраторы канала и повторите');
      }
    }

    // PRIVATE_CHANNEL_REQUEST: invite-ссылка с creates_join_request:true — единственный
    // способ получить нормальный "Request to Join" UX в приватном канале (обычная
    // exportChatInviteLink даёт мгновенное вступление без approval). Создаём один раз и
    // кэшируем в БД — повторные initialize() (reactivate/update) не плодят новые ссылки.
    // Это ОБЩАЯ ссылка канала — fallback для захода в бота напрямую, минуя лендинг (см.
    // handleStart). У каждого лендинга есть СВОЯ отдельная ссылка (Landing.tgInviteLink,
    // см. createLandingInviteLink ниже, вызывается из LandingsService.publish()) — именно
    // она даёт точную атрибуцию "какой лендинг привёл подписчика" в handleJoinRequest.
    if (mode === 'PRIVATE_CHANNEL_REQUEST' && channel.tgChannelId && !channel.tgInviteLink) {
      try {
        const inviteLink = await this.createInviteLink(bot, channel.tgChannelId, 'TrafficCRM landing');
        await this.prisma.channel.update({ where: { id: channel.id }, data: { tgInviteLink: inviteLink } });
        channel.tgInviteLink = inviteLink;
      } catch (error) {
        throw new Error(`Не удалось создать invite-ссылку канала: ${(error as Error).message}`);
      }
    }

    // Доп. метаданные из Telegram — только для отображения карточки канала в UI (название,
    // фото, число участников), не критичны для работы канала. Поэтому отдельный try/catch:
    // ошибка здесь не должна ронять initialize() целиком (бот уже инициализирован и рабочий).
    await this.fetchAndSaveMetadata(bot, channel);

    // setWebhook требует реальный публичный HTTPS URL и валидный токен —
    // в локальной разработке без ngrok/реального бота это ожидаемо упадёт.
    // initialize() поэтому регистрирует bot в bots-карте даже при ошибке setWebhook,
    // чтобы handleUpdate() (вызываемый из WebhooksController) мог быть протестирован
    // напрямую синтетическими апдейтами без сети.
    this.bots.set(channel.id, bot);

    const webhookUrl = `${this.config.get<string>('API_URL')}/api/v1/webhooks/telegram/${channel.id}`;
    // allowed_updates явно — chat_member НЕ входит в дефолтный набор Telegram (вместе с
    // message_reaction/message_reaction_count), без явного перечисления вступления в публичный
    // канал (без approval) никогда бы не дошли до бота. callback_query добавлен 2026-07-21
    // (баг-репорт пользователя: нажатие "Да" в диалоге с менеджером ничего не делало и бот
    // молчал, без единой ошибки в логах) — этого типа тоже не было в списке, поэтому Telegram
    // вообще не присылал апдейты о нажатии inline-кнопок на этот вебхук, ни разу, с самого
    // начала (проблема была не только у новой фичи с менеджерами — mgr_dlg_yes/no, WelcomeButtons/
    // scenario-кнопки — все они были URL-кнопками до сих пор, поэтому не проявлялось раньше).
    await bot.api.setWebhook(webhookUrl, {
      allowed_updates: ['message', 'edited_message', 'message_reaction', 'chat_join_request', 'my_chat_member', 'chat_member', 'callback_query'],
    });
  }

  // creates_join_request:true — общий механизм и для общей ссылки канала (initialize()
  // выше), и для персональных ссылок лендингов (createLandingInviteLink ниже). Вынесено в
  // отдельный метод, чтобы не дублировать вызов + оборачивание ошибки в двух местах.
  private async createInviteLink(bot: Bot, chatId: string, name: string): Promise<string> {
    const invite = await bot.api.createChatInviteLink(chatId, { name, creates_join_request: true });
    return invite.invite_link;
  }

  // Персональная invite-ссылка лендинга — вызывается из LandingsService.publish(), не при
  // каждом рендере страницы (внешний Telegram API-вызов не место в горячем пути рендера).
  // Возвращает null, если у канала нет смысла создавать ссылку (не Telegram/не
  // PRIVATE_CHANNEL_REQUEST/канал ещё не инициализирован) — вызывающий код просто не
  // проставляет Landing.tgInviteLink в этом случае, лендинг продолжает работать через
  // общую ссылку канала (Channel.tgInviteLink), просто без пер-лендинговой атрибуции.
  async createLandingInviteLink(channel: Channel, landingName: string): Promise<string | null> {
    if (channel.type !== 'TELEGRAM' || channel.tgMode !== 'PRIVATE_CHANNEL_REQUEST' || !channel.tgChannelId) return null;

    const bot = this.getBot(channel.id);
    if (!bot) {
      this.logger.warn(`createLandingInviteLink: канал ${channel.id} ещё не инициализирован`);
      return null;
    }

    try {
      return await this.createInviteLink(bot, channel.tgChannelId, landingName);
    } catch (error) {
      this.logger.warn(`createLandingInviteLink failed for channel ${channel.id}: ${(error as Error).message}`);
      return null;
    }
  }

  // Персональная invite-ссылка НА ВИЗИТ (запрос пользователя 2026-08-31, см. комментарий у
  // ONE_TIME_INVITE_TTL_SECONDS выше) — вызывается из TrackingService.buildTelegramRedirectUrl,
  // при реальном клике/авто-редиректе на /tg-redirect (не на каждый показ страницы, тот же
  // принцип "внешний вызов не в горячем пути рендера", что и у createLandingInviteLink выше).
  // attribution — уже полностью готовый блок (читается из существующего start:<code>, тот же
  // самый, что уже пишет LandingRendererService.injectTrackingScripts для BOT_DIRECT/PERSONAL_DM
  // — просто переиспользуется, а не строится заново). Возвращает null при любой проблеме
  // (канал не PRIVATE_CHANNEL_REQUEST, бот не поднят, ошибка Bot API) — вызывающий код тогда
  // просто откатывается на прежнее поведение (общая ссылка лендинга/канала + очередь).
  // visitCode — start:<code> визита: по нему повторные нажатия получают ту же ссылку (см.
  // VISIT_INVITE_REUSE_TTL_SECONDS).
  async createOneTimeInviteLink(
    channel: Pick<Channel, 'id' | 'type' | 'tgMode' | 'tgChannelId'>,
    attribution: CachedLandingAttribution,
    visitCode?: string,
  ): Promise<string | null> {
    if (channel.type !== 'TELEGRAM' || channel.tgMode !== 'PRIVATE_CHANNEL_REQUEST' || !channel.tgChannelId) return null;

    const reuseKey = visitCode ? `visit-invite:${channel.id}:${visitCode}` : null;
    if (reuseKey) {
      const existing = await this.redis.get(reuseKey);
      if (existing) return existing;
    }

    // Пока действует ограничение Telegram (429 с retry_after), вызов заранее обречён — а каждый
    // лишний вызов в это время только продлевает ограничение. Сразу откатываемся на общую ссылку.
    const cooldownKey = `invite-link-cooldown:${channel.id}`;
    if (await this.redis.exists(cooldownKey)) return null;

    const bot = this.getBot(channel.id);
    if (!bot) return null;

    try {
      // member_limit НЕЛЬЗЯ указывать вместе с creates_join_request:true (реальное ограничение
      // Bot API, проверено перед реализацией) — только expire_date, ссылка отзывается явно в
      // handleJoinRequest после использования, либо истекает сама, если так и не пригодилась.
      const invite = await bot.api.createChatInviteLink(channel.tgChannelId, {
        name: 'TrafficCRM per-visit',
        creates_join_request: true,
        expire_date: Math.floor(Date.now() / 1000) + ONE_TIME_INVITE_TTL_SECONDS,
      });
      const hash = extractInviteHash(invite.invite_link);
      if (!hash) return invite.invite_link; // не должно случиться (та же схема, что и у createInviteLink), но не блокирует редирект
      await this.redis.set(
        oneTimeInviteRedisKey(hash),
        JSON.stringify({ ...attribution, visitInviteKey: reuseKey }),
        'EX',
        ONE_TIME_INVITE_TTL_SECONDS,
      );
      if (reuseKey) await this.redis.set(reuseKey, invite.invite_link, 'EX', VISIT_INVITE_REUSE_TTL_SECONDS);
      return invite.invite_link;
    } catch (error) {
      const retryAfter = error instanceof GrammyError ? error.parameters?.retry_after : undefined;
      if (retryAfter) await this.redis.set(cooldownKey, '1', 'EX', retryAfter);
      this.logger.warn(`createOneTimeInviteLink failed for channel ${channel.id}: ${(error as Error).message}`);
      return null;
    }
  }

  // Подтягивает название/число участников/фото из Telegram, чтобы карточка канала в UI сразу
  // показывала реальные данные, а не только то, что пользователь вручную ввёл при подключении.
  // Фото канала приоритетнее фото бота (более узнаваемо для пользователя), фото бота — fallback,
  // если канала нет (BOT_DIRECT) или у канала фото не установлено.
  private async fetchAndSaveMetadata(bot: Bot, channel: Channel): Promise<void> {
    try {
      const data: { tgBotId: string; tgBotFirstName: string; tgChannelTitle?: string; tgChannelMembersCount?: number; tgAvatarFileId?: string } = {
        tgBotId: String(bot.botInfo.id),
        tgBotFirstName: bot.botInfo.first_name,
      };

      if (channel.tgChannelId) {
        const chat = await bot.api.getChat(channel.tgChannelId);
        if (chat.title) data.tgChannelTitle = chat.title;
        if (chat.photo) data.tgAvatarFileId = chat.photo.big_file_id;
        try {
          data.tgChannelMembersCount = await bot.api.getChatMemberCount(channel.tgChannelId);
        } catch {
          // не у всех типов чатов доступно (например, каналов без публичной статистики) — не критично
        }
      }

      if (!data.tgAvatarFileId) {
        const botChat = await bot.api.getChat(bot.botInfo.id);
        if (botChat.photo) data.tgAvatarFileId = botChat.photo.big_file_id;
      }

      await this.prisma.channel.update({ where: { id: channel.id }, data });
    } catch (error) {
      this.logger.warn(`Не удалось получить метаданные Telegram для канала ${channel.id}: ${(error as Error).message}`);
    }
  }

  // Профильное фото самого клиента (не путать с fetchAndSaveMetadata — то фото канала/бота).
  // Не критичный сбой — тот же принцип, что и у fetchAndSaveMetadata, не должен ронять
  // обработку join/chat_member при таймауте/ошибке Telegram.
  private async fetchProfilePhotoFileId(bot: Bot, tgUserId: number): Promise<string | undefined> {
    try {
      const photos = await bot.api.getUserProfilePhotos(tgUserId, { limit: 1 });
      const sizes = photos.photos[0];
      return sizes?.[sizes.length - 1]?.file_id;
    } catch (error) {
      this.logger.warn(`fetchProfilePhotoFileId failed for user ${tgUserId}: ${(error as Error).message}`);
      return undefined;
    }
  }

  // Приблизительная страна клиента для PRIVATE_CHANNEL_REQUEST (запрос пользователя
  // 2026-07-04) — Telegram Bot API вообще не отдаёт страну пользователя, единственный
  // источник — IP визита на лендинг, закэшированный LandingRendererService в Redis на 30 минут
  // (ключ landing-visit-country:{landingId}, LANDING_VISIT_TTL_SECONDS — поднято с 5 минут
  // 2026-07-24, см. комментарий там же). Осознанно приблизительно: если на лендинг почти
  // одновременно зайдёт два разных человека, может подставиться не тот — согласовано.
  private async getCachedLandingCountry(landingId: string | undefined): Promise<string | undefined> {
    if (!landingId) return undefined;
    const cached = await this.redis.get(`landing-visit-country:${landingId}`);
    return cached ?? undefined;
  }

  // Сколько последних визитов заглядываем вперёд очереди, выбирая заявку на вступление (см.
  // getCachedLandingAttribution ниже) — баг-репорт пользователя 2026-08-20: при плотном трафике
  // на один лендинг (десяток+ визитов за считанные минуты) строгий FIFO мог выдать реальному
  // человеку атрибуцию визита, где Facebook сам не подставил рекламные макросы (campaign_id и
  // т.п. остались {{...}} и корректно обнулились ещё в injectTrackingScripts, см. UNSUBSTITUTED_
  // MACRO_PATTERN) — хотя буквально следом в той же очереди стоял визит с полностью рабочей
  // атрибуцией.
  //
  // Поднято с 10 до 100 (баг-репорт пользователя 2026-08-31, "часть лидов вообще без кампании/
  // объявления, у конкурентов работает лучше") — живая проверка по nginx-логам конкретного
  // проекта нашла ВТОРОЙ, ранее не задокументированный вид того же сбоя на стороне Facebook:
  // помимо буквальных нерасшифрованных "{{campaign.id}}", часть реальных кликов (подтверждено
  // по логам — реальные Instagram/Facebook in-app браузеры, не боты) приходят с campaign_id/
  // campaign_name/adset_id и т.п. ПОЛНОСТЬЮ ОТСУТСТВУЮЩИМИ из URL (не строка-заглушка, а сам
  // параметр не подставлен вообще), при этом ad_id/ad_name/fbclid — приходят исправно (эти поля
  // не требуют от Facebook подниматься по иерархии объявление→группа→кампания). На лендингах с
  // плотным трафиком (сотни визитов/час) комбинация обоих видов сбоя даёт долю "плохих" визитов
  // заметно выше, чем закладывалось при исходном окне в 10 — реальная заявка на вступление могла
  // проскочить мимо хорошего кандидата, который стоял в очереди чуть дальше 10-й позиции.
  // LRANGE на 100 элементов при кэпе очереди в 500 (см. LTRIM ниже) — по-прежнему копеечная
  // операция, не полный обход, а ощутимо более устойчивое окно поиска.
  private static readonly ATTRIBUTION_LOOKAHEAD = 100;

  // Полный блок атрибуции (fbclid/ttclid/utm/пиксель/рекламные макросы + метка баера, Фаза 3.6)
  // — тот же приём и та же приблизительность, что и у getCachedLandingCountry выше, тот же
  // 30-минутный кэш по landingId (LandingRendererService.injectTrackingScripts). Раньше здесь
  // читался только buyerRef — баг-репорт пользователя 2026-07-23: у новых подписчиков
  // PRIVATE_CHANNEL_REQUEST не было вообще никаких FB-данных, и Subscribe/Dialogue-события не
  // доходили до Facebook (TrackingService.recordEvent требует реальную атрибуцию с 2026-07-21).
  // FIFO-очередь, не последнее значение (см. запись в LandingRendererService.
  // injectTrackingScripts, тот же баг-репорт 2026-08-19) — разбирает визиты в порядке
  // поступления, поэтому визит ДРУГОГО человека на тот же лендинг больше не перезаписывает и не
  // ворует атрибуцию текущей заявки на вступление.
  //
  // Баг-репорт пользователя 2026-08-20 (реальный кейс — баер Игорь, клиент Sandra): при плотном
  // трафике (15 визитов за 15 минут на один лендинг) строгий LPOP иногда выдавал визит, у
  // которого Facebook НЕ подставил ad_id/campaign_id и т.п. (сбой на стороне площадки, не наш
  // баг — см. UNSUBSTITUTED_MACRO_PATTERN), хотя рядом в очереди стояли визиты с полной рабочей
  // атрибуцией. Теперь заглядываем вперёд на ATTRIBUTION_LOOKAHEAD визитов и предпочитаем первый
  // с непустым campaignId (признак, что макросы Facebook реально подставились для этого показа);
  // если во всём окне ни у одного нет campaignId — забираем самый старый как раньше (чистый
  // FIFO), лучше приблизительная атрибуция, чем вообще никакой.
  private async getCachedLandingAttribution(landingId: string | undefined): Promise<CachedLandingAttribution | undefined> {
    if (!landingId) return undefined;
    const key = `landing-visit-attribution:${landingId}`;
    let candidates: string[];
    try {
      candidates = await this.redis.lrange(key, 0, TelegramProvider.ATTRIBUTION_LOOKAHEAD - 1);
    } catch (error) {
      // Переходный период сразу после деплоя (см. rpushSelfHealing в LandingRendererService) —
      // ключ ещё может быть старой строкой (SET), LRANGE на неё бросает WRONGTYPE. Подчищаем и
      // считаем так же, как отсутствие атрибуции — не должно ронять регистрацию подписчика.
      if (String(error).includes('WRONGTYPE')) {
        await this.redis.del(key);
      }
      return undefined;
    }
    if (!candidates.length) return undefined;

    let chosenRaw = candidates[0];
    for (const raw of candidates) {
      try {
        if ((JSON.parse(raw) as CachedLandingAttribution).campaignId) {
          chosenRaw = raw;
          break;
        }
      } catch {
        // мусор вместо валидного JSON — пропускаем при выборе, LREM ниже его не тронет, если он
        // в итоге не оказался выбранным; если единственный кандидат — отвалится на JSON.parse
        // ниже, как и раньше.
      }
    }
    // LREM удаляет ИМЕННО выбранную запись по значению — не весь LRANGE-диапазон, остальные
    // просмотренные-но-непригодные визиты остаются в очереди для следующей заявки.
    await this.redis.lrem(key, 1, chosenRaw);

    try {
      return JSON.parse(chosenRaw);
    } catch {
      return undefined;
    }
  }

  // Точное сопоставление по одноразовой ссылке (см. createOneTimeInviteLink выше) — без всякого
  // приближения, в отличие от getCachedLandingAttribution выше (которая остаётся fallback'ом
  // для ссылок, созданных до этой фичи, или когда createOneTimeInviteLink не смог создать
  // ссылку на конкретном клике). Ключ одноразовый — DEL сразу после чтения; ссылка также
  // отзывается явно (fire-and-forget, не блокирует обработку самой заявки).
  private async consumeOneTimeInviteAttribution(usedInviteLink: string, channel: Channel): Promise<CachedLandingAttribution | undefined> {
    const hash = extractInviteHash(usedInviteLink);
    if (!hash) return undefined;
    const key = oneTimeInviteRedisKey(hash);
    const raw = await this.redis.get(key);
    if (!raw) return undefined;
    await this.redis.del(key);
    const bot = this.getBot(channel.id);
    if (bot && channel.tgChannelId) {
      bot.api.revokeChatInviteLink(channel.tgChannelId, usedInviteLink).catch(() => {});
    }
    try {
      const attribution = JSON.parse(raw) as CachedLandingAttribution;
      if (attribution.visitInviteKey) await this.redis.del(attribution.visitInviteKey);
      return attribution;
    } catch {
      return undefined;
    }
  }

  private async handleJoinRequest(ctx: Context, channel: Channel) {
    const tgUser = ctx.chatJoinRequest?.from;
    if (!tgUser) return;

    // Telegram сообщает боту, через какую именно invite-ссылку пришла заявка
    // (ctx.chatJoinRequest.invite_link.invite_link). Сначала проверяем совпадение с
    // персональной ссылкой КОНКРЕТНОГО лендинга (Landing.tgInviteLink) — это даёт точную
    // пер-лендинговую атрибуцию (запрос пользователя 2026-07-02: "подписчики отдельно на
    // каждый лэнд"); если не нашли — проверяем общую ссылку канала (Channel.tgInviteLink,
    // fallback для захода в бота напрямую, минуя любой лендинг). У канала может быть и
    // третья invite-ссылка (например, созданная вручную админом отдельно от CRM) — заявки
    // по ней тоже одобряем (не мешаем людям вступать в канал), но НЕ заводим
    // Client/Subscribe: в CRM должны попадать только реальные подписчики с лендинга/бота,
    // а не все подряд, кто нашёл канал другим путём.
    const usedInviteLink = ctx.chatJoinRequest?.invite_link?.invite_link;
    let landingId: string | undefined;
    let isFromOurLanding = false;

    // Точное совпадение по одноразовой ссылке ЭТОГО визита (запрос пользователя 2026-08-31, см.
    // createOneTimeInviteLink/ONE_TIME_INVITE_TTL_SECONDS выше) — проверяется ПЕРВЫМ, до общей
    // ссылки лендинга: если ссылка одноразовая, никакого угадывания через очередь ниже вообще не
    // требуется, landingId и вся атрибуция уже лежат в payload по точному ключу.
    let oneTimeAttribution: CachedLandingAttribution | undefined;
    if (usedInviteLink) {
      oneTimeAttribution = await this.consumeOneTimeInviteAttribution(usedInviteLink, channel);
      if (oneTimeAttribution) {
        landingId = oneTimeAttribution.landingId ?? undefined;
        isFromOurLanding = true;
      }
    }

    // Не одноразовая ссылка (createOneTimeInviteLink не смог создать её на этом клике, либо
    // ссылка создана ДО этой фичи/используется старым, ещё не обновлённым лендингом) — прежнее
    // поведение без изменений: общая ссылка лендинга/канала + FIFO/lookahead-очередь ниже.
    if (!isFromOurLanding && usedInviteLink) {
      const landing = await this.prisma.landing.findFirst({
        where: { projectId: channel.projectId, tgInviteLink: usedInviteLink, deletedAt: null },
        select: { id: true },
      });
      if (landing) {
        landingId = landing.id;
        isFromOurLanding = true;
      } else if (usedInviteLink === channel.tgInviteLink) {
        isFromOurLanding = true;
      }
    }

    if (!isFromOurLanding) {
      try {
        await this.approveJoinRequestMaybeDelayed(ctx.chatJoinRequest!.chat.id, tgUser.id, channel, false);
      } catch (error) {
        this.logger.error(`Error approving untracked join request for channel ${channel.id}: ${(error as Error).message}`);
      }
      return;
    }

    // Повторная заявка, пока первая ждёт одобрения (задержка tgJoinDelaySeconds): человек нажал
    // «Вступить» ещё раз, и Telegram прислал новую заявку — нередко уже по общей ссылке лендинга,
    // если персональная ссылка не создалась (429). Раньше она проходила весь путь заново: общая
    // очередь визитов отдавала ЧУЖОЙ визит, из него заполнялись пустые поля клиента (баер,
    // ttclid), в пиксели уходил второй Subscribe, а вторая отложенная заявка отправляла
    // приветствие ещё раз (живой случай 2026-09-19: клиент админа с Facebook получил баера с
    // TikTok). Клиент и событие уже записаны первой заявкой, приветствие уйдёт с ней же — эту
    // просто одобряем, не трогая очередь и атрибуцию.
    const existingClient = await this.clientsService.findByTgId(String(tgUser.id), channel.projectId);
    const repeatWindowMs = (channel.tgJoinDelaySeconds ?? 0) * 1000 + REPEAT_JOIN_WINDOW_MS;
    if (
      existingClient?.subscribedAt &&
      existingClient.isSubscribed &&
      Date.now() - existingClient.subscribedAt.getTime() < repeatWindowMs
    ) {
      this.logger.log(`Повторная заявка ${tgUser.id} в канал ${channel.id} до одобрения первой — атрибуция не меняется`);
      try {
        await this.approveJoinRequestMaybeDelayed(ctx.chatJoinRequest!.chat.id, tgUser.id, channel, false);
      } catch (error) {
        this.logger.error(`Error approving repeat join request for channel ${channel.id}: ${(error as Error).message}`);
      }
      return;
    }

    try {
      const bot = this.bots.get(channel.id);
      // oneTimeAttribution уже точно наша, без всякой очереди — getCachedLandingCountry/
      // getCachedLandingAttribution (приближение по shared-ключу лендинга) не нужны вообще,
      // когда у нас уже есть точный per-visit результат.
      const [tgPhotoUrl, country, attribution] = await Promise.all([
        bot ? this.fetchProfilePhotoFileId(bot, tgUser.id) : undefined,
        oneTimeAttribution ? Promise.resolve(oneTimeAttribution.countryCode ?? undefined) : this.getCachedLandingCountry(landingId),
        oneTimeAttribution ? Promise.resolve(oneTimeAttribution) : this.getCachedLandingAttribution(landingId),
      ]);

      const client = await this.clientsService.findOrCreate({
        projectId: channel.projectId,
        landingId,
        abTestGroupId: attribution?.abTestGroupId ?? undefined,
        // Запрос пользователя 2026-08-31 ("как показано у конкурентов") — честная запись
        // реальной ссылки, по которой пришла ЭТА заявка (одноразовая per-visit или общая
        // лендинга/канала, см. Client.tgInviteLink в schema.prisma), а не восстановленная
        // задним числом.
        tgInviteLink: usedInviteLink ?? undefined,
        buyerId: attribution?.buyerRef ?? undefined,
        fbclid: attribution?.fbclid ?? undefined,
        ttclid: attribution?.ttclid ?? undefined,
        scclid: attribution?.scclid ?? undefined,
        ipAddress: attribution?.ip ?? undefined,
        userAgent: attribution?.userAgent ?? undefined,
        fbp: attribution?.fbp ?? undefined,
        countryCode: attribution?.countryCode ?? undefined,
        utmSource: attribution?.utmSource ?? undefined,
        utmMedium: attribution?.utmMedium ?? undefined,
        utmCampaign: attribution?.utmCampaign ?? undefined,
        utmContent: attribution?.utmContent ?? undefined,
        pixelId: attribution?.pixelId ?? undefined,
        adId: attribution?.adId ?? undefined,
        adName: attribution?.adName ?? undefined,
        adsetId: attribution?.adsetId ?? undefined,
        adsetName: attribution?.adsetName ?? undefined,
        campaignId: attribution?.campaignId ?? undefined,
        campaignName: attribution?.campaignName ?? undefined,
        placement: attribution?.placement ?? undefined,
        siteSourceName: attribution?.siteSourceName ?? undefined,
        tgUserId: String(tgUser.id),
        tgUsername: tgUser.username,
        tgFirstName: tgUser.first_name,
        tgLastName: tgUser.last_name,
        tgLanguage: tgUser.language_code,
        tgIsPremium: tgUser.is_premium ?? false,
        tgPhotoUrl,
        country,
        channelType: 'TELEGRAM',
        subscribedAt: new Date(),
      });

      // Client/Subscribe-событие (и пиксели через recordEvent) пишутся ДО одобрения и
      // независимо от задержки — согласовано с пользователем 2026-07-03: атрибуция для
      // рекламных площадок фиксируется в момент реальной заявки, искусственная задержка
      // одобрения не должна её сдвигать. Откладывается только сам approveChatJoinRequest
      // (и вместе с ним — приветственное сообщение, см. approveJoinRequestMaybeDelayed).
      await this.trackingService.recordEvent(channel.projectId, {
        eventName: 'Subscribe',
        clientId: client.id,
        tgUserId: String(tgUser.id),
        landingId,
        abTestGroupId: attribution?.abTestGroupId ?? undefined,
        source: 'SERVER',
      });

      await this.approveJoinRequestMaybeDelayed(ctx.chatJoinRequest!.chat.id, tgUser.id, channel, true);
    } catch (error) {
      if (error instanceof ClientLimitReachedException) {
        await ctx.api.declineChatJoinRequest(ctx.chatJoinRequest!.chat.id, tgUser.id);
        return;
      }
      this.logger.error(`Error handling join request for channel ${channel.id}: ${(error as Error).message}`);
    }
  }

  // channel.tgJoinDelaySeconds > 0 — approve (и приветствие) уходят отложенной BullMQ-джобой
  // (JoinRequestApprovalProcessor) вместо синхронного вызова прямо в вебхуке. 0/null — прежнее
  // поведение без каких-либо изменений, очередь даже не участвует.
  private async approveJoinRequestMaybeDelayed(chatId: number, tgUserId: number, channel: Channel, sendWelcome: boolean): Promise<void> {
    if (channel.tgJoinDelaySeconds && channel.tgJoinDelaySeconds > 0) {
      await this.joinRequestQueue.add(
        'approve-join-request',
        { channelId: channel.id, chatId, tgUserId, sendWelcome },
        { delay: channel.tgJoinDelaySeconds * 1000, removeOnComplete: true, removeOnFail: 50 },
      );
      return;
    }

    const bot = this.bots.get(channel.id);
    if (!bot) {
      this.logger.warn(`approveJoinRequestMaybeDelayed: нет инстанса бота для канала ${channel.id}`);
      return;
    }
    try {
      await bot.api.approveChatJoinRequest(chatId, tgUserId);
    } catch (error) {
      // USER_ALREADY_PARTICIPANT — пользователь уже состоит в канале (повторная заявка тем же
      // аккаунтом без выхода из канала между попытками, живой репорт пользователя 2026-07-21) —
      // "принять в канал" уже неактуально, но Client/Subscribe только что записан как НОВЫЙ
      // подписчик (см. recordEvent выше в handleJoinRequest) — приветствие должно уйти всё
      // равно. Любая другая ошибка (например HIDE_REQUESTER_MISSING — заявку отозвали) означает,
      // что реального вступления не произошло — пробрасываем как раньше, без приветствия.
      if (!(error instanceof GrammyError && /USER_ALREADY_PARTICIPANT/.test(error.description))) {
        throw error;
      }
    }
    if (sendWelcome) await this.triggerScenario(String(tgUserId), channel, 'SUBSCRIBE');
  }

  private async handleStart(ctx: Context, channel: Channel) {
    const startParam = ctx.match as string;

    // /start — стандартный способ "активировать" бота в Telegram (в т.ч. после разблокировки:
    // нажатие Start шлёт именно /start, не произвольный текст) — раньше этот хендлер вообще
    // не вызывал recordInboundMessage (это делал только catch-all handleIncomingText ниже, до
    // которого /start в принципе не доходит — grammy останавливается на первом сработавшем
    // обработчике). Из-за этого isBotActive никогда не сбрасывался обратно в true после
    // разблокировки через Start, а firstDialogueAt/lastDialogueAt не обновлялись вовсе для
    // ботов, где основной сценарий входа — именно /start (баг-репорт пользователя 2026-07-17:
    // "после того как пользователь написал боту и активировал его... бот не пишется как
    // активированным").
    // Атрибуция (fbclid/pixelId/рекламные макросы) читается ДО recordInboundMessage ниже и
    // передаётся в него напрямую (не только через отдельный updateTracking) — баг-репорт
    // пользователя 2026-07-23: для BOT_DIRECT recordInboundMessage тут же шлёт Dialogue-событие
    // (countBotAsDialogue), которое проверяет атрибуцию клиента (TrackingService.recordEvent →
    // hasAdAttribution). Если это самое первое сообщение от нового клиента, recordInboundMessage
    // сам его создаёт (findOrCreate) — отдельный updateTracking ПОСЛЕ него был бы бесполезен
    // (клиента для апдейта ещё не существовало в момент чтения), поэтому атрибуция передаётся
    // сюда явно, а updateTracking остаётся для случая, когда клиент уже существовал раньше.
    let attribution: {
      fbclid?: string; ttclid?: string; scclid?: string; ip?: string; userAgent?: string; countryCode?: string; fbp?: string;
      utmSource?: string; utmCampaign?: string; pixelId?: string;
      adId?: string; adName?: string; adsetId?: string; adsetName?: string; campaignId?: string;
      campaignName?: string; placement?: string; siteSourceName?: string; buyerRef?: string;
    } | undefined;

    if (startParam) {
      const trackingDataRaw = await this.redis.get(`start:${startParam}`);
      if (trackingDataRaw) {
        attribution = JSON.parse(trackingDataRaw);

        await this.clientsService.updateTracking(String(ctx.from?.id), channel.projectId, {
          fbclid: attribution?.fbclid,
          ttclid: attribution?.ttclid,
          scclid: attribution?.scclid,
          // Тот же баг, что нашли в findOrCreate/handleJoinRequest (запрос пользователя
          // 2026-07-29) — ip/userAgent/countryCode/fbp были в этом же JSON-блоке всё это время
          // (trackingData в LandingRendererService), просто не читались тут.
          ipAddress: attribution?.ip,
          userAgent: attribution?.userAgent,
          countryCode: attribution?.countryCode,
          fbp: attribution?.fbp,
          utmSource: attribution?.utmSource,
          utmCampaign: attribution?.utmCampaign,
          pixelId: attribution?.pixelId,
          adId: attribution?.adId,
          adName: attribution?.adName,
          adsetId: attribution?.adsetId,
          adsetName: attribution?.adsetName,
          campaignId: attribution?.campaignId,
          campaignName: attribution?.campaignName,
          placement: attribution?.placement,
          siteSourceName: attribution?.siteSourceName,
          buyerId: attribution?.buyerRef,
        });

        // Одноразовый код — удаляется после использования
        await this.redis.del(`start:${startParam}`);
      }
    }

    // Трафик напрямую в бота (запрос пользователя 2026-10-23): реклама ведёт сразу в бота по
    // ссылке go_<code>…, атрибуция берётся из самой ссылки (BotLink) и макросов кабинета в её
    // хвосте. Код с лендинга (start:<code> выше) приоритетнее и сюда не доходит. Кто из нажавших
    // Start — лид, решает воронка проекта (2026-10-24, funnel-config.ts: leadBotStart); без
    // сохранённой воронки — как раньше: в режиме «Сразу в бота» по ссылке на бота всегда, любой —
    // при tgDirectTraffic.
    const funnel = await this.funnelConfig.forChannel(channel);
    const fromLanding = !!attribution;
    const botLink = !attribution && funnel.leadBotStart !== 'OFF' ? await this.resolveBotLink(channel, startParam) : null;
    if (botLink) {
      attribution = botLink.attribution;
      if (ctx.from?.id) {
        await this.clientsService.updateTracking(String(ctx.from.id), channel.projectId, {
          utmSource: attribution.utmSource,
          utmCampaign: attribution.utmCampaign,
          pixelId: attribution.pixelId,
          adId: attribution.adId,
          campaignId: attribution.campaignId,
          buyerId: attribution.buyerRef,
        });
      }
    }
    const isDirectLead =
      funnel.leadBotStart === 'ALL' ||
      (funnel.leadBotStart === 'TRACKED' && (fromLanding || !!botLink)) ||
      (funnel.leadBotStart === 'LINKS' && !!botLink);

    if (ctx.from?.id) {
      const wasLead = isDirectLead
        ? !!(await this.clientsService.findByTgId(String(ctx.from.id), channel.projectId))?.subscribedAt
        : true;
      try {
        await this.clientsService.recordInboundMessage(channel.projectId, {
          tgUserId: String(ctx.from.id),
          tgUsername: ctx.from.username,
          tgFirstName: ctx.from.first_name,
          tgLastName: ctx.from.last_name,
          treatAsSubscriber: isDirectLead,
          viaBot: true,
          countBotAsDialogue: funnel.dialogueBotMessage,
          buyerId: attribution?.buyerRef,
          fbclid: attribution?.fbclid,
          ttclid: attribution?.ttclid,
          scclid: attribution?.scclid,
          ipAddress: attribution?.ip,
          userAgent: attribution?.userAgent,
          countryCode: attribution?.countryCode,
          fbp: attribution?.fbp,
          utmSource: attribution?.utmSource,
          utmCampaign: attribution?.utmCampaign,
          pixelId: attribution?.pixelId,
          adId: attribution?.adId,
          adName: attribution?.adName,
          adsetId: attribution?.adsetId,
          adsetName: attribution?.adsetName,
          campaignId: attribution?.campaignId,
          campaignName: attribution?.campaignName,
          placement: attribution?.placement,
          siteSourceName: attribution?.siteSourceName,
        });
      } catch (error) {
        this.logger.warn(`recordInboundMessage (start) failed for channel ${channel.id}: ${(error as Error).message}`);
      }
      if (isDirectLead && !wasLead) {
        await this.registerDirectLead(channel, String(ctx.from.id), botLink?.id, attribution?.buyerRef);
      }
      await this.chatStore.linkClient(channel, String(ctx.from.id));
    }

    // Убрано 2026-07-21 (запрос пользователя): раньше здесь для PRIVATE_CHANNEL_REQUEST
    // отправлялось сообщение с кнопкой "Подать заявку на вступление" — актуально было только
    // пока заявки требовали ручного нажатия. Заявки в chat_join_request одобряются автоматически
    // (см. approveJoinRequestMaybeDelayed ниже) без участия /start вообще — а это сообщение к
    // тому же ошибочно переиспользовало channel.tgWelcomeMessage (тот предназначен для
    // отправки ПОСЛЕ одобрения заявки, см. sendWelcomeMessage), из-за чего выглядело так, будто
    // приветственное сообщение уже ушло, хотя реальная отправка после approve могла не сработать.
  }

  private async resolveBotLink(channel: Channel, startParam: string | undefined) {
    const parsed = parseBotLinkStart(startParam);
    if (!parsed) return null;
    const link = await this.prisma.botLink.findFirst({
      where: { code: parsed.code, projectId: channel.projectId, deletedAt: null },
    });
    if (!link) return null;
    return {
      id: link.id,
      attribution: {
        utmSource: BOT_LINK_UTM_SOURCE[link.source],
        utmCampaign: link.name,
        pixelId: link.pixelId ?? undefined,
        adId: parsed.adId,
        campaignId: parsed.campaignId,
        buyerRef: link.buyerId ?? undefined,
      },
    };
  }

  // Человек впервые стал лидом прямого трафика: subscribedAt (с ним он попадает в статистику
  // проекта — у нового клиента его уже поставил findOrCreate, у того, кто раньше писал боту мимо
  // воронки, ставим здесь), ссылка на бота, затем то же, что при вступлении в канал: событие
  // Subscribe (пиксели, автоворонки) и сценарий «Подписка» — приветствие.
  private async registerDirectLead(channel: Channel, tgUserId: string, botLinkId: string | undefined, buyerId: string | undefined) {
    try {
      const client = await this.clientsService.findByTgId(tgUserId, channel.projectId);
      if (!client) return; // лимит клиентов компании — findOrCreate отказал
      await this.prisma.client.update({
        where: { id: client.id },
        data: {
          subscribedAt: client.subscribedAt ?? new Date(),
          isSubscribed: true,
          botLinkId: client.botLinkId ?? botLinkId,
        },
      });
      await this.trackingService.recordEvent(channel.projectId, {
        eventName: 'Subscribe',
        clientId: client.id,
        tgUserId,
        buyerRef: buyerId,
        source: 'SERVER',
      });
      await this.triggerScenario(tgUserId, channel, 'SUBSCRIBE');
    } catch (error) {
      this.logger.warn(`registerDirectLead failed for channel ${channel.id}: ${(error as Error).message}`);
    }
  }

  private async handlePurchaseCommand(ctx: Context, channel: Channel) {
    if (!channel.tgChannelId) {
      await ctx.reply('❌ Канал ещё не настроен (отсутствует tgChannelId)');
      return;
    }

    // Дока сама отмечает "только для админов канала", но не даёт код проверки —
    // без неё любой написавший боту в личку мог бы регистрировать чужие покупки
    // и засорять Purchase-события, искажая оптимизацию рекламы в FB/TikTok.
    try {
      const member = await ctx.api.getChatMember(channel.tgChannelId, ctx.from!.id);
      if (!['administrator', 'creator'].includes(member.status)) {
        await ctx.reply('❌ Команда доступна только администраторам канала');
        return;
      }
    } catch (error) {
      this.logger.warn(`/purchase admin check failed for channel ${channel.id}: ${(error as Error).message}`);
      await ctx.reply('❌ Не удалось проверить права доступа');
      return;
    }

    const args = (ctx.match as string)?.split(' ') || [];
    if (args.length < 2) {
      await ctx.reply('❌ Неверный формат.\nИспользуй: /purchase @username 150\nили: /purchase 123456789 150 USD');
      return;
    }

    const identifier = args[0];
    const amount = parseFloat(args[1]);
    const currency = args[2] || 'USD';

    if (isNaN(amount) || amount <= 0) {
      await ctx.reply('❌ Неверная сумма');
      return;
    }

    const client = identifier.startsWith('@')
      ? await this.clientsService.findByUsername(identifier.slice(1), channel.projectId)
      : await this.clientsService.findByTgId(identifier, channel.projectId);

    if (!client) {
      await ctx.reply(`❌ Клиент ${identifier} не найден в базе`);
      return;
    }

    await this.purchasesService.create(channel.projectId, client.id, { amount, currency, source: 'bot' });

    const name = client.tgFirstName || client.tgUsername || 'Клиент';
    await ctx.reply(`✅ Покупка зарегистрирована!\n👤 ${name}\n💰 ${amount} ${currency}\n📊 Событие записано для аналитики`);
  }

  // Список менеджеров (запрос пользователя 2026-07-21) — регистронезависимое сравнение,
  // username в БД уже нормализован без "@" (см. CreateChannelDto.tgManagerUsernames).
  // Проверка перед сменой входа на канал (ChannelsService.switchEntry): бот проекта — админ канала.
  // Через уже запущенного бота, а без него — по токену.
  async assertBotIsChannelAdmin(channel: Channel): Promise<void> {
    if (!channel.tgBotToken) throw new Error('У проекта нет бота — он нужен, чтобы принимать заявки и видеть вступления');
    if (!channel.tgChannelId) throw new Error('Не указан ID канала — добавьте его в настройках канала');
    const api = this.bots.get(channel.id)?.api ?? new Api(channel.tgBotToken);
    const me = await api.getMe();
    let member: Awaited<ReturnType<Api['getChatMember']>>;
    try {
      member = await api.getChatMember(channel.tgChannelId, me.id);
    } catch (error) {
      throw new Error(`Не удалось проверить права бота в канале: ${(error as Error).message}`);
    }
    if (!['administrator', 'creator'].includes(member.status)) {
      throw new Error(`Бот @${me.username} не администратор канала — добавьте его в администраторы и повторите`);
    }
  }

  // Перехват сообщений менеджера и кнопки под карточкой клиента — вынесены из initialize()
  // (2026-10-24), чтобы те же обработчики вешались и на дополнительных ботов проекта
  // (ExtraBotsService). channel для дополнительного бота — канал проекта с id и списком менеджеров
  // этого бота: логика менеджера читает только id (ключи Redis), projectId и tgManagerUsernames.
  //
  // Менеджеры перехватываются ПЕРВЫМИ, до любых bot.command/bot.on, чтобы поймать сообщение
  // менеджера независимо от его типа (пересланное медиа без подписи не дошло бы до message:text)
  // и не дать ему стать Client / попасть в сценарии. Быстрый выход, если менеджеров нет.
  useManagerInterceptor(bot: Bot, channel: Channel): void {
    bot.use(async (ctx, next) => {
      if (
        (channel.tgManagerUsernames?.length ?? 0) > 0 &&
        ctx.message &&
        this.isManager(channel, ctx.from?.username)
      ) {
        await this.handleManagerMessage(ctx, channel);
        return;
      }
      await next();
    });
  }

  // Кнопки под карточкой клиента в чате менеджера (см. handleManagerMessage).
  useManagerCallbacks(bot: Bot, channel: Channel): void {
    bot.callbackQuery(/^mgr_dlg:(.+)$/, async (ctx) => {
      await this.handleManagerDialogueButton(ctx, channel, ctx.match[1]);
    });
    bot.callbackQuery(/^mgr_buy:(.+)$/, async (ctx) => {
      await this.handleManagerPurchaseButton(ctx, channel, ctx.match[1]);
    });
    bot.callbackQuery('mgr_cancel', async (ctx) => {
      await this.handleManagerCancelButton(ctx, channel);
    });
    // Кнопки из карточек, отправленных до 2026-09-17 ("✅ Да, диалог" / "❌ Нет"), — в чатах
    // менеджеров они остались и должны продолжать работать.
    bot.callbackQuery(/^mgr_dlg_yes:(.+)$/, async (ctx) => {
      await this.handleManagerDialogueButton(ctx, channel, ctx.match[1]);
    });
    bot.callbackQuery('mgr_dlg_no', async (ctx) => {
      await ctx.answerCallbackQuery();
      await ctx.editMessageReplyMarkup();
    });
  }

  private isManager(channel: Channel, username?: string): boolean {
    if (!username) return false;
    return (channel.tgManagerUsernames ?? []).some((u) => u.toLowerCase() === username.toLowerCase());
  }

  // Единственный вход для сообщений от менеджера — команда не хочет подключать личный
  // MTProto-аккаунт, но всё равно ведёт диалоги с клиентами вне системы (свой личный Telegram,
  // WhatsApp и т.п.) и фиксирует их через бота. Клиента можно указать тремя способами (запрос
  // пользователя 2026-09-17): переслать его сообщение (Telegram кладёт автора в forward_origin),
  // прислать @username / ссылку t.me / упоминание, или прислать числовой Telegram ID. Второй и
  // третий способ нужны, когда у клиента включено "скрывать отправителя при пересылке" — тогда
  // узнать его по пересылке невозможно, это ограничение самого Telegram.
  // Дальше бот показывает карточку клиента с двумя кнопками: "Диалог" (записывается сразу) и
  // "Покупка" (бот ждёт следующим сообщением сумму в долларах, см. MANAGER_PURCHASE_TTL_SECONDS).
  private async handleManagerMessage(ctx: Context, channel: Channel): Promise<void> {
    const message = ctx.message;
    if (!message || !ctx.from) return;
    const pendingKey = managerPurchaseKey(channel.id, ctx.from.id);
    const origin = message.forward_origin;
    const text = (message.text ?? '').trim();

    if (!origin && text.startsWith('/')) {
      const command = text.split(/[\s@]/)[0].toLowerCase();
      if (command === '/cancel') {
        const pending = await this.readManagerPurchase(pendingKey);
        if (pending) {
          await this.redis.del(pendingKey);
          await this.clearManagerPromptButtons(ctx, pending, '✖ Отменено');
          await ctx.reply('Ввод суммы отменён.');
        } else {
          await ctx.reply('Сейчас нечего отменять.');
        }
        return;
      }
      await ctx.reply(MANAGER_HELP_TEXT);
      return;
    }

    // Бот ждёт сумму покупки: число — это сумма. Исключение — число из 7+ цифр, это ID
    // следующего клиента. @username, ссылка или пересылка тоже означают, что менеджер перешёл
    // к другому клиенту, и ожидание суммы снимается ниже.
    const pending = await this.readManagerPurchase(pendingKey);
    if (pending && !origin && looksLikeAmountInput(text) && !looksLikeUserIdInsteadOfAmount(text)) {
      await this.handleManagerAmount(ctx, channel, pendingKey, pending, text);
      return;
    }

    let identifier: ClientIdentifier | null = null;
    if (origin) {
      if (origin.type !== 'user') {
        await ctx.reply(
          'Не удалось определить отправителя — клиент скрывает себя при пересылке. ' +
            'Пришлите вместо этого его @username или Telegram ID цифрами.',
        );
        return;
      }
      identifier = { kind: 'id', value: String(origin.sender_user.id) };
    } else if (text) {
      identifier = parseClientIdentifier(text, message.entities ?? []);
    }

    if (!identifier) {
      if (pending && !origin) {
        await ctx.reply('Введите сумму в долларах цифрами, например 150 или 49.99, или нажмите «Отмена».');
      } else if (looksLikeAmountInput(text)) {
        await ctx.reply('Чтобы записать покупку, сначала пришлите клиента (пересланное сообщение, @username или ID), затем нажмите «Покупка».');
      } else {
        await ctx.reply(MANAGER_HELP_TEXT);
      }
      return;
    }

    const client =
      identifier.kind === 'id'
        ? await this.clientsService.findByTgId(identifier.value, channel.projectId)
        : await this.clientsService.findByUsername(identifier.value, channel.projectId);

    if (!client) {
      const label =
        identifier.kind === 'username'
          ? `@${identifier.value}`
          : origin?.type === 'user' && origin.sender_user.username
            ? `@${origin.sender_user.username} (ID ${identifier.value})`
            : `с ID ${identifier.value}`;
      // Голое число из 7+ цифр бот считает ID клиента, а не суммой (см.
      // looksLikeUserIdInsteadOfAmount). Если сумму всё-таки ждут, подсказываем, как ввести её
      // однозначно — иначе крупный депозит выглядел бы как «клиент не найден» без объяснений.
      const amountHint = !looksLikeAmountInput(text)
        ? ''
        : pending
          ? '\nЕсли это сумма покупки — отправьте её со знаком доллара или с копейками, например $1000000 или 1000000.00.'
          : '\nЕсли это сумма покупки — сначала пришлите клиента и нажмите «Покупка».';
      await ctx.reply(`Клиент ${label} не найден среди клиентов этого проекта.${amountHint}`);
      return;
    }

    // Новый клиент — прежнее ожидание суммы больше не актуально.
    if (pending) {
      await this.redis.del(pendingKey);
      await this.clearManagerPromptButtons(ctx, pending, '✖ Отменено — выбран другой клиент');
    }

    await ctx.reply(`${describeClientForManager(client)}\n\n${MANAGER_CARD_QUESTION}`, {
      reply_markup: {
        inline_keyboard: [
          [
            { text: '💬 Диалог', callback_data: `mgr_dlg:${client.id}` },
            { text: '💰 Покупка', callback_data: `mgr_buy:${client.id}` },
          ],
        ],
      },
    });
  }

  private async handleManagerDialogueButton(ctx: Context, channel: Channel, clientId: string): Promise<void> {
    if (!this.isManager(channel, ctx.from?.username)) {
      await ctx.answerCallbackQuery();
      return;
    }
    // Двойное нажатие не должно дважды увеличивать счётчик сообщений клиента.
    const lock = await this.redis.set(`mgr-dlg-lock:${clientId}`, '1', 'EX', 10, 'NX');
    if (!lock) {
      await ctx.answerCallbackQuery({ text: 'Уже записываем…' });
      return;
    }
    let isFirst: boolean;
    try {
      isFirst = await this.clientsService.recordManualDialogue(clientId, channel.projectId, 'MANAGER_CONFIRM');
    } catch (error) {
      this.logger.warn(`Manager dialogue button failed for channel ${channel.id}: ${(error as Error).message}`);
      await this.redis.del(`mgr-dlg-lock:${clientId}`);
      await ctx.answerCallbackQuery({
        text: error instanceof NotFoundException ? 'Клиент не найден' : 'Ошибка, попробуйте ещё раз',
      });
      return;
    }
    await ctx.answerCallbackQuery({ text: isFirst ? 'Диалог записан' : 'Диалог уже был записан' });

    // Карточка остаётся с кнопкой "Покупка": после диалога менеджеру часто нужно сразу
    // записать и депозит.
    const status = isFirst ? '✅ Диалог записан' : '☑️ Диалог уже был зарегистрирован раньше — в пиксели повторно не отправлен';
    const cardText = stripCardQuestion(ctx.callbackQuery?.message && 'text' in ctx.callbackQuery.message ? ctx.callbackQuery.message.text : undefined);
    try {
      await ctx.editMessageText(`${cardText ? `${cardText}\n\n` : ''}${status}`, {
        reply_markup: { inline_keyboard: [[{ text: '💰 Покупка', callback_data: `mgr_buy:${clientId}` }]] },
      });
    } catch (error) {
      this.logger.debug(`Manager card edit skipped: ${(error as Error).message}`);
    }
  }

  private async handleManagerPurchaseButton(ctx: Context, channel: Channel, clientId: string): Promise<void> {
    if (!this.isManager(channel, ctx.from?.username) || !ctx.from || !ctx.chat) {
      await ctx.answerCallbackQuery();
      return;
    }
    const client = await this.prisma.client.findFirst({ where: { id: clientId, projectId: channel.projectId, deletedAt: null } });
    if (!client) {
      await ctx.answerCallbackQuery({ text: 'Клиент не найден' });
      return;
    }
    await ctx.answerCallbackQuery();

    const pendingKey = managerPurchaseKey(channel.id, ctx.from.id);
    const previous = await this.readManagerPurchase(pendingKey);
    if (previous) await this.clearManagerPromptButtons(ctx, previous, '✖ Отменено — начат ввод новой покупки');

    const prompt = await ctx.reply(
      `💰 Покупка для ${clientDisplayName(client)}\nВведите сумму в долларах, например 150 или 49.99.`,
      { reply_markup: { inline_keyboard: [[{ text: '✖ Отмена', callback_data: 'mgr_cancel' }]] } },
    );
    const state: ManagerPurchasePending = {
      clientId: client.id,
      clientName: clientDisplayName(client),
      chatId: ctx.chat.id,
      promptMessageId: prompt.message_id,
    };
    await this.redis.set(pendingKey, JSON.stringify(state), 'EX', MANAGER_PURCHASE_TTL_SECONDS);
  }

  private async handleManagerCancelButton(ctx: Context, channel: Channel): Promise<void> {
    if (!this.isManager(channel, ctx.from?.username) || !ctx.from) {
      await ctx.answerCallbackQuery();
      return;
    }
    const pendingKey = managerPurchaseKey(channel.id, ctx.from.id);
    const pending = await this.readManagerPurchase(pendingKey);
    // Отмена под старым запросом суммы не должна сбрасывать более новый.
    if (pending && pending.promptMessageId === ctx.callbackQuery?.message?.message_id) {
      await this.redis.del(pendingKey);
    }
    await ctx.answerCallbackQuery({ text: 'Отменено' });
    const text = ctx.callbackQuery?.message && 'text' in ctx.callbackQuery.message ? ctx.callbackQuery.message.text : undefined;
    try {
      await ctx.editMessageText(`${text ? `${text}\n\n` : ''}✖ Отменено`);
    } catch (error) {
      this.logger.debug(`Manager prompt edit skipped: ${(error as Error).message}`);
    }
  }

  private async handleManagerAmount(
    ctx: Context,
    channel: Channel,
    pendingKey: string,
    pending: ManagerPurchasePending,
    text: string,
  ): Promise<void> {
    const parsed = parseUsdAmount(text);
    if ('error' in parsed) {
      const reason =
        parsed.error === 'too_large'
          ? `Столько записать нельзя — максимум $${formatUsd(MAX_PURCHASE_AMOUNT_USD)}. Проверьте сумму и отправьте ещё раз.`
          : parsed.error === 'too_small'
            ? 'Сумма должна быть больше нуля.'
            : 'Не понял сумму. Введите её цифрами в долларах, например 150 или 49.99.';
      await ctx.reply(reason);
      return;
    }

    // Забираем ожидание атомарно: если тот же апдейт пришёл дважды, покупку создаст только один.
    if ((await this.redis.del(pendingKey)) === 0) return;

    const client = await this.prisma.client.findFirst({ where: { id: pending.clientId, projectId: channel.projectId, deletedAt: null } });
    if (!client) {
      await ctx.reply('Клиент больше не найден в проекте — покупка не записана.');
      return;
    }

    try {
      // Ключ привязан к сообщению с суммой: повторная доставка того же апдейта от Telegram не
      // создаст вторую покупку.
      await this.purchasesService.create(channel.projectId, client.id, {
        amount: parsed.amount,
        currency: 'USD',
        source: 'bot',
        idempotencyKey: `tg-manager:${channel.id}:${ctx.chat!.id}:${ctx.message!.message_id}`,
      });
    } catch (error) {
      this.logger.error(`Manager purchase failed for channel ${channel.id}, client ${client.id}: ${(error as Error).message}`);
      await this.redis.set(pendingKey, JSON.stringify(pending), 'EX', MANAGER_PURCHASE_TTL_SECONDS);
      await ctx.reply('Не удалось записать покупку. Отправьте сумму ещё раз.');
      return;
    }

    const amountLabel = `$${formatUsd(parsed.amount)}`;
    await this.clearManagerPromptButtons(ctx, pending, `✅ Записано: ${amountLabel}`);

    const updated = await this.prisma.client.findUnique({
      where: { id: client.id },
      select: { purchasesCount: true, totalSpent: true },
    });
    const kind = client.purchasesCount === 0 ? 'первый депозит' : 'повторный депозит';
    const totals = updated ? `\nВсего покупок: ${updated.purchasesCount} на $${formatUsd(Number(updated.totalSpent))}` : '';
    await ctx.reply(`✅ Покупка ${amountLabel} записана (${kind})\n👤 ${clientDisplayName(client)}${totals}`);
  }

  private async readManagerPurchase(key: string): Promise<ManagerPurchasePending | null> {
    const raw = await this.redis.get(key);
    if (!raw) return null;
    try {
      return JSON.parse(raw) as ManagerPurchasePending;
    } catch {
      await this.redis.del(key);
      return null;
    }
  }

  // Убирает кнопку "Отмена" под запросом суммы и дописывает итог. Сообщение могло быть уже
  // изменено или удалено — это не должно мешать основному действию.
  // editMessageText без reply_markup заодно убирает клавиатуру.
  private async clearManagerPromptButtons(ctx: Context, pending: ManagerPurchasePending, suffix: string): Promise<void> {
    try {
      await ctx.api.editMessageText(pending.chatId, pending.promptMessageId, `💰 Покупка для ${pending.clientName}\n${suffix}`);
    } catch (error) {
      this.logger.debug(`Manager prompt cleanup skipped: ${(error as Error).message}`);
    }
  }

  private async handleMemberUpdate(ctx: Context, channel: Channel) {
    // my_chat_member — статус самого БОТА в чате (не обычного участника). Bot API шлёт это
    // событие в ДВУХ принципиально разных случаях (см. документацию типа ChatMemberUpdated):
    // 1) chat.type === 'private' — это ЕДИНСТВЕННЫЙ случай, когда Telegram вообще присылает
    //    my_chat_member для приватного чата: пользователь заблокировал ('kicked') или
    //    разблокировал ('member') бота лично у себя. Это НЕ имеет отношения к самому каналу.
    // 2) chat — реальная группа/канал (channel.tgChannelId) — тут 'left'/'kicked' значит
    //    бота выгнали ИЗ КАНАЛА, это уже настоящая причина деактивировать весь канал.
    // Раньше эти два случая не различались — ЛЮБАЯ блокировка бота ОДНИМ пользователем
    // деактивировала ВЕСЬ канал целиком (баг-репорт пользователя 2026-07-18: "когда
    // пользователь заблокировал бота, телеграм канал отключился от моей CRM").
    const chat = ctx.myChatMember?.chat;
    const newStatus = ctx.myChatMember?.new_chat_member.status;
    if (!chat || !newStatus) return;

    if (chat.type === 'private') {
      const tgUserId = String(chat.id);
      if (newStatus === 'kicked') {
        this.logger.warn(`User ${tgUserId} blocked the bot for channel ${channel.id}`);
        await this.clientsService.markBotBlocked(tgUserId, channel.projectId);
      } else if (newStatus === 'member') {
        // Прямой сигнал разблокировки в реальном времени от самого Telegram — надёжнее и
        // быстрее, чем ждать входящего сообщения (recordInboundMessage/viaBot, см.
        // feedback_client_bot_activated_status) — оставляем оба механизма, они подстраховывают
        // друг друга, а не заменяют один другой.
        this.logger.log(`User ${tgUserId} unblocked the bot for channel ${channel.id}`);
        await this.clientsService.markBotUnblocked(tgUserId, channel.projectId);
      }
      return;
    }

    // Сам канал/группа — бота реально кикнули/он вышел, деактивируем канал целиком (исходное
    // поведение, чтобы health-check и UI сразу отражали реальное состояние).
    if (newStatus === 'left' || newStatus === 'kicked') {
      this.logger.warn(`Bot removed from chat for channel ${channel.id} (status=${newStatus})`);
      await this.prisma.channel.update({
        where: { id: channel.id },
        data: { isActive: false },
      });
      this.bots.delete(channel.id);
    }
  }

  // chat_member — статус ДРУГОГО участника (не бота). Покрывает вступление в публичный
  // канал/группу, где approval не требуется (chat_join_request там вообще не шлётся) —
  // без этого обработчика такие подписчики никогда не попадали бы в базу.
  private async handleChatMemberUpdate(ctx: Context, channel: Channel) {
    const update = ctx.chatMember;
    if (!update) return;

    const wasMember = ['member', 'administrator', 'creator'].includes(update.old_chat_member.status);
    const isMember = ['member', 'administrator', 'creator'].includes(update.new_chat_member.status);
    const tgUser = update.new_chat_member.user;
    if (tgUser.is_bot) return; // защитный фильтр — статус самого бота должен идти через my_chat_member, не сюда

    if (!wasMember && isMember) {
      // chat_member срабатывает на КАЖДОЕ вступление в канал независимо от того, как
      // человек попал внутрь — в т.ч. на само одобрение заявки из handleJoinRequest (даёт
      // дубль Subscribe) и, что хуже, на вступления по ЛЮБОЙ другой invite-ссылке канала —
      // например, с лендинга другого трафик-сервиса, никак не связанного с нашей CRM.
      // Для PRIVATE_CHANNEL_REQUEST есть handleJoinRequest — единственный источник правды для
      // НАСТОЯЩЕЙ подписки воронки, с фильтрацией по invite-ссылке (наш лендинг/наш канал vs
      // чужая ссылка) — здесь эту атрибуцию так же строго не восстановить, поэтому subscribedAt
      // (влияет на статистику/рекламную атрибуцию по всему проекту, см. choke points в
      // CLAUDE.md) через эту ветку не ставим никогда (реальный баг-репорт пользователя
      // 2026-07-03: "в канал попадают по другому лендингу... и показывает их на нашей
      // платформе"). Но человек, оказавшийся в канале НЕ через нашу заявку (админ добавил
      // вручную, чужая ссылка и т.п.), — это ровно то, что пользователь просил отдельно видеть
      // 2026-07-21 ("внешние контакты... те кто подписался недавно, не по нашей воронке") —
      // фиксируем как внешнюю подписку (externalSubscribedAt), без Subscribe-события в воронку.
      // Какие вступления — лид, решает воронка (leadChannelJoin); без сохранённой воронки внешней
      // подпиской они были только в режиме «Приватный канал» — legacyFunnelConfig это воспроизводит.
      if ((await this.funnelConfig.forChannel(channel)).leadChannelJoin === 'OFF') {
        const existing = await this.clientsService.findByTgId(String(tgUser.id), channel.projectId);
        if (existing?.subscribedAt) return; // уже учтён через handleJoinRequest — не дублируем

        const bot = this.bots.get(channel.id);
        const tgPhotoUrl = bot ? await this.fetchProfilePhotoFileId(bot, tgUser.id) : undefined;
        await this.clientsService.findOrCreate({
          projectId: channel.projectId,
          tgUserId: String(tgUser.id),
          tgUsername: tgUser.username,
          tgFirstName: tgUser.first_name,
          tgLastName: tgUser.last_name,
          tgLanguage: tgUser.language_code,
          tgIsPremium: tgUser.is_premium ?? false,
          tgPhotoUrl,
          channelType: 'TELEGRAM',
          markSubscribed: false,
          externalSubscribedAt: new Date(),
        });
        return;
      }

      const bot = this.bots.get(channel.id);
      const tgPhotoUrl = bot ? await this.fetchProfilePhotoFileId(bot, tgUser.id) : undefined;

      const client = await this.clientsService.findOrCreate({
        projectId: channel.projectId,
        tgUserId: String(tgUser.id),
        tgUsername: tgUser.username,
        tgFirstName: tgUser.first_name,
        tgLastName: tgUser.last_name,
        tgLanguage: tgUser.language_code,
        tgIsPremium: tgUser.is_premium ?? false,
        tgPhotoUrl,
        channelType: 'TELEGRAM',
        subscribedAt: new Date(),
      });

      await this.trackingService.recordEvent(channel.projectId, {
        eventName: 'Subscribe',
        clientId: client.id,
        tgUserId: String(tgUser.id),
        source: 'SERVER',
      });
      return;
    }

    if (wasMember && !isMember) {
      await this.clientsService.markUnsubscribed(String(tgUser.id), channel.projectId);
      await this.triggerScenario(String(tgUser.id), channel, 'UNSUBSCRIBE');
    }
  }

  // Ловит любое текстовое сообщение, не перехваченное bot.command('start'/'purchase') выше
  // (см. регистрацию в initialize()). "/xxx" — пользовательская команда-сценарий, всё
  // остальное — дефолтное сообщение. Без анти-спам лимита (согласовано с пользователем
  // 2026-07-03) — бот отвечает на каждое нераспознанное сообщение, включая повторы подряд.
  private async handleIncomingText(ctx: Context, channel: Channel): Promise<void> {
    const text = ctx.message?.text?.trim();
    const tgUserId = ctx.from?.id;
    if (!text || !tgUserId) return;

    // Диалог — запрос пользователя 2026-07-04. Не блокирует ответ сценария ниже, но и не
    // должен уронить его при сбое — best-effort, как и остальной учёт метаданных в этом файле.
    try {
      await this.clientsService.recordInboundMessage(channel.projectId, {
        tgUserId: String(tgUserId),
        tgUsername: ctx.from?.username,
        tgFirstName: ctx.from?.first_name,
        tgLastName: ctx.from?.last_name,
        // Бот-канал всегда имеет отдельное реальное событие подписки (join-request/
        // chat_member) — если Client тут ещё не существовал, значит человек написал боту
        // напрямую, минуя нашу воронку.
        treatAsSubscriber: false,
        viaBot: true,
        countBotAsDialogue: (await this.funnelConfig.forChannel(channel)).dialogueBotMessage,
      });
    } catch (error) {
      this.logger.warn(`recordInboundMessage failed for channel ${channel.id}: ${(error as Error).message}`);
    }

    if (text.startsWith('/')) {
      // "/price@botname args" → "price" — отбрасываем @botname (Telegram добавляет его в
      // группах) и аргументы после команды.
      const command = text.slice(1).split(/[\s@]/)[0].toLowerCase();
      if (command) await this.triggerScenario(String(tgUserId), channel, 'COMMAND', command);
      return;
    }

    await this.triggerScenario(String(tgUserId), channel, 'DEFAULT');
  }

  // Находит активный сценарий по (channel, triggerType, command) и запускает его цепочку
  // шагов через BotScenarioEngineService (запрос пользователя 2026-07-22, объединение
  // сценариев с автоворонками — сообщение/задержка/условие теперь могут повторяться сколько
  // угодно раз подряд, а не одно сообщение с одной задержкой, как раньше). Публичный —
  // вызывается отсюда (message:text/chat_member/join-request), из ChannelsService.
  // triggerScenario (канало-агностичная обёртка, используется из PurchasesService для
  // FIRST_DEPOSIT/REPEAT_DEPOSIT) и из approveJoinRequestMaybeDelayed/
  // JoinRequestApprovalProcessor с triggerType='SUBSCRIBE' — замена бывшего одиночного
  // sendWelcomeMessage (запрос пользователя 2026-07-25: приветственное сообщение переехало
  // из настроек бота в обычный сценарий с триггером "Подписка", тот же движок цепочки шагов,
  // что и у остальных). clientId — best-effort (сценарии срабатывают и для холодных контактов
  // без Client вообще, см. BotScenarioEngineService.evaluateCondition).
  async triggerScenario(channelUserId: string, channel: Channel, triggerType: BotScenarioTrigger, command?: string): Promise<void> {
    const scenario = await this.prisma.botScenario.findFirst({
      where: { channelId: channel.id, triggerType, command: command ?? '', isActive: true, deletedAt: null, isAbTestVariant: false },
    });
    if (!scenario) return; // сценарий просто не настроен — в т.ч. нормальный случай для DEFAULT

    const chosenId = await this.pickAbTestVariant(scenario);

    const client = await this.clientsService.findByTgId(channelUserId, channel.projectId);
    await this.scenarioEngine.trigger(chosenId, channelUserId, channel, client?.id);
  }

  // A/B-тест сценариев (запрос пользователя 2026-07-25, "как мы сделали для груп лэндингов") —
  // случайный взвешенный выбор варианта НА КАЖДОЕ срабатывание, без привязки к клиенту
  // (согласовано с пользователем явно, тот же принцип, что уже принят для A/B лендингов —
  // см. LandingRendererService.pickAbTestGroupVariant, здесь тот же алгоритм). Для одноразовых
  // триггеров (SUBSCRIBE/FIRST_DEPOSIT/UNSUBSCRIBE) это не создаёт разночтений — повторного
  // срабатывания физически не бывает; для повторяющихся (REPEAT_DEPOSIT/DEFAULT/COMMAND) один
  // и тот же клиент может со временем получить оба варианта — статистика A/B считает это как
  // есть, не пытается разделить клиентов "поровну" между вариантами.
  private async pickAbTestVariant(primary: BotScenario): Promise<string> {
    if (!primary.abTestGroupId) return primary.id;

    const members = await this.prisma.botScenario.findMany({
      where: { abTestGroupId: primary.abTestGroupId, isActive: true, deletedAt: null },
      select: { id: true, abTestWeight: true },
    });
    if (members.length <= 1) return primary.id;

    const totalWeight = members.reduce((sum, m) => sum + (m.abTestWeight ?? 0), 0) || members.length;
    let roll = Math.random() * totalWeight;
    for (const m of members) {
      roll -= m.abTestWeight ?? totalWeight / members.length;
      if (roll <= 0) return m.id;
    }
    return members[members.length - 1].id;
  }

  // Ответ оператора из встроенного чата (запрос пользователя 2026-10-23). Не рассылка: одно
  // сообщение одному человеку в ответ на его же сообщение, оператору нужен результат сразу
  // (доставлено/ошибка), поэтому без очереди — как и ответы сценариев внутри вебхука. Текст
  // уходит без parse_mode: оператор пишет обычный текст, и «<», «&» должны дойти как есть.
  async sendChatMessage(
    channel: Channel,
    peerId: string,
    payload: { text?: string; file?: ChatOutgoingFile; replyToExternalId?: string | null },
  ): Promise<{ messageId: string; mediaType?: string; fileId?: string }> {
    const bot = this.bots.get(channel.id);
    if (!bot) throw new Error('Бот проекта не подключён — ответить через него нельзя');
    return this.sendChatMessageWithBot(bot, peerId, payload);
  }

  // Удалить сообщение переписки (2026-10-26). Bot API: в личке бот удаляет свои и входящие
  // сообщения, но только моложе 48 часов.
  async deleteChatMessage(channel: Channel, peerId: string, messageId: string): Promise<void> {
    const bot = this.bots.get(channel.id);
    if (!bot) throw new Error('Бот проекта не подключён');
    await this.deleteChatMessageWithBot(bot, peerId, messageId);
  }

  async deleteChatMessageWithBot(bot: Bot, peerId: string, messageId: string): Promise<void> {
    await bot.api.deleteMessage(peerId, Number(messageId));
  }

  // Ядро отправки ответа из чата — общее для основного и дополнительных ботов (ExtraBotsService).
  async sendChatMessageWithBot(
    bot: Bot,
    peerId: string,
    payload: { text?: string; file?: ChatOutgoingFile; replyToExternalId?: string | null },
  ): Promise<{ messageId: string; mediaType?: string; fileId?: string }> {
    const text = payload.text?.trim() || undefined;
    // Ответ на сообщение (2026-10-26): цитата у первого отправленного; если исходное уже удалено —
    // Telegram всё равно отправит, без цитаты.
    const reply = payload.replyToExternalId
      ? { reply_parameters: { message_id: Number(payload.replyToExternalId), allow_sending_without_reply: true } }
      : {};

    if (!payload.file) {
      const sent = await bot.api.sendMessage(peerId, text ?? '', reply);
      return { messageId: String(sent.message_id) };
    }

    const input = new InputFile(payload.file.buffer, payload.file.filename);
    // Подпись к файлу в Telegram ограничена 1024 символами — длинный текст уходит вторым сообщением.
    const caption = text && text.length <= 1024 ? text : undefined;
    const { mimetype, kind } = payload.file;
    let sent: { message_id: number };
    let mediaType: string;
    // Голосовое и кружок (2026-10-25, шаблоны ответов) — тип задан явно, файл уже подготовлен
    // (ogg/opus и квадратное mp4 — см. ChatTemplatesService). У кружка подписи не бывает.
    if (kind === 'voice') {
      sent = await bot.api.sendVoice(peerId, input, { caption, ...reply });
      mediaType = 'voice';
    } else if (kind === 'video_note') {
      sent = await bot.api.sendVideoNote(peerId, input, reply);
      mediaType = 'video_note';
      if (text) await bot.api.sendMessage(peerId, text);
      return { messageId: String(sent.message_id), mediaType, fileId: this.extractFileId(sent) };
    } else if (/^image\/(jpeg|png|webp)$/.test(mimetype)) {
      sent = await bot.api.sendPhoto(peerId, input, { caption, ...reply });
      mediaType = 'photo';
    } else if (mimetype === 'video/mp4') {
      sent = await bot.api.sendVideo(peerId, input, { caption, ...reply });
      mediaType = 'video';
    } else {
      sent = await bot.api.sendDocument(peerId, input, { caption, ...reply });
      mediaType = 'document';
    }
    if (text && !caption) await bot.api.sendMessage(peerId, text);
    return { messageId: String(sent.message_id), mediaType, fileId: this.extractFileId(sent) };
  }

  // Правка своего сообщения (2026-10-26): текст — editMessageText, у файла — подпись.
  async editChatMessageWithBot(bot: Bot, peerId: string, messageId: string, text: string, isMedia: boolean): Promise<void> {
    if (isMedia) await bot.api.editMessageCaption(peerId, Number(messageId), { caption: text });
    else await bot.api.editMessageText(peerId, Number(messageId), text);
  }

  async editChatMessage(channel: Channel, peerId: string, messageId: string, text: string, isMedia: boolean): Promise<void> {
    const bot = this.bots.get(channel.id);
    if (!bot) throw new Error('Бот проекта не подключён');
    await this.editChatMessageWithBot(bot, peerId, messageId, text, isMedia);
  }

  // Наша реакция на сообщение (2026-10-26); null — снять.
  async setReactionWithBot(bot: Bot, peerId: string, messageId: string, emoji: string | null): Promise<void> {
    await bot.api.setMessageReaction(peerId, Number(messageId), emoji ? [{ type: 'emoji', emoji: emoji as ReactionTypeEmoji['emoji'] }] : []);
  }

  // «Печатает…» у клиента, пока оператор набирает ответ (2026-10-26). Ошибки не важны.
  async sendTyping(bot: Bot | undefined, peerId: string): Promise<void> {
    if (bot) await bot.api.sendChatAction(peerId, 'typing').catch(() => undefined);
  }

  botFor(channel: Channel): Bot | undefined {
    return this.bots.get(channel.id);
  }

  // Файл из переписки по file_id — для просмотра медиа во встроенном чате. Через Api по токену,
  // а не через this.bots: канал мог быть отключён, а история переписки должна открываться.
  async downloadChatFile(channel: Channel, fileId: string): Promise<{ body: ReadableStream<Uint8Array>; contentType: string | null; filePath: string }> {
    if (!channel.tgBotToken) throw new NotFoundException('У канала нет бота');
    return this.downloadFileByToken(channel.tgBotToken, fileId, this.bots.get(channel.id)?.api);
  }

  // Файл по file_id через любой бот — общий для основного и дополнительных ботов.
  async downloadFileByToken(token: string, fileId: string, api?: Api): Promise<{ body: ReadableStream<Uint8Array>; contentType: string | null; filePath: string }> {
    const file = await (api ?? new Api(token)).getFile(fileId);
    if (!file.file_path) throw new NotFoundException('Файл недоступен');
    const res = await fetch(`https://api.telegram.org/file/bot${token}/${file.file_path}`);
    if (!res.ok || !res.body) throw new NotFoundException('Файл недоступен');
    return { body: res.body, contentType: res.headers.get('content-type'), filePath: file.file_path };
  }

  async sendMessage(channelUserId: string, options: SendMessageOptions, channel: Channel): Promise<SendMessageResult> {
    const bot = this.bots.get(channel.id);
    if (!bot) {
      this.logger.warn(`sendMessage: no bot instance for channel ${channel.id}`);
      return { success: false, error: 'Бот не инициализирован для этого канала' };
    }

    try {
      const reply_markup = options.buttons
        ? { inline_keyboard: [options.buttons.map((b) => ({ text: b.text, url: b.url }))] }
        : undefined;
      const parse_mode = options.parseMode || 'HTML';

      if (options.mediaGroup && options.mediaGroup.length > 1) {
        // Альбом (sendMediaGroup) — Bot API ограничения, отличные от одиночной отправки:
        // подпись можно повесить на любой элемент, кладём на первый (так альбом с текстом
        // выглядит для получателя, как единое сообщение с подписью снизу); reply_markup
        // здесь вообще не поддерживается API — если есть кнопки, шлём их отдельным
        // сообщением следом за альбомом (тот же приём, что и текст у video_note выше).
        // InputFile вместо URL-ссылки на каждый элемент — баг-репорт пользователя 2026-07-18:
        // реальные фото с камеры (6+MB) стабильно валили sendMediaGroup ("WEBPAGE_CURL_FAILED"/
        // "WEBPAGE_MEDIA_EMPTY") — у fetch-по-ссылке подсистемы Telegram есть свой лимит
        // размера/поведения, заметно строже нашего собственного (см. также одиночный photo/
        // video ниже — тот же класс проблемы, тот же фикс).
        const group = options.mediaGroup;
        const sendAlbum = (media: (string | InputFile)[]) =>
          bot.api.sendMediaGroup(
            channelUserId,
            group.map((item, i) => ({
              type: item.type,
              media: media[i],
              ...(i === 0 && options.text ? { caption: options.text, parse_mode } : {}),
            })),
          );
        const uploadAll = () => Promise.all(group.map((item) => this.fetchAsInputFile(item.url)));
        const cachedIds = await Promise.all(group.map((item) => this.getCachedFileId(channel, item.url)));
        let sent: Awaited<ReturnType<typeof sendAlbum>>;
        if (cachedIds.every((id): id is string => !!id)) {
          try {
            sent = await sendAlbum(cachedIds);
          } catch (error) {
            if (!this.isStaleFileIdError(error)) throw error;
            await Promise.all(group.map((item) => this.forgetFileId(channel, item.url)));
            sent = await sendAlbum(await uploadAll());
          }
        } else {
          sent = await sendAlbum(await uploadAll());
        }
        await Promise.all(group.map((item, i) => this.rememberFileId(channel, item.url, this.extractFileId(sent[i]))));
        if (reply_markup) {
          // Отдельный try/catch — если это follow-up сообщение упадёт, альбом (уже
          // реально доставленный) не должен задним числом считаться неотправленным
          // (тот же баг 2026-07-17, что и у video_note ниже: одно исключение в общем
          // try/catch перечёркивало успех уже случившейся отправки).
          try {
            await bot.api.sendMessage(channelUserId, '​', { reply_markup });
          } catch (buttonsError) {
            this.logger.warn(`album follow-up buttons failed for channel ${channel.id}: ${(buttonsError as Error).message}`);
          }
        }
      } else if (options.mediaUrl && options.mediaType) {
        switch (options.mediaType) {
          case 'photo': {
            // InputFile вместо URL — та же причина, что и у альбома выше: реальные фото с
            // камеры (6+MB) стабильно не проходили через fetch-по-ссылке Telegram
            // ("failed to get HTTP URL content" / "wrong type of the web page content" —
            // оба это внутренний webpage-фетчер Telegram, у него более жёсткий лимит, чем
            // у нашего собственного 50MB), а через реальную загрузку байт — проходят.
            const mediaUrl = options.mediaUrl;
            await this.sendWithFileIdCache(
              channel,
              mediaUrl,
              (media) => bot.api.sendPhoto(channelUserId, media, { caption: options.text, parse_mode, reply_markup }),
              () => this.fetchAsInputFile(mediaUrl),
            );
            break;
          }
          case 'video': {
            const mediaUrl = options.mediaUrl;
            await this.sendWithFileIdCache(
              channel,
              mediaUrl,
              (media) => bot.api.sendVideo(channelUserId, media, { caption: options.text, parse_mode, reply_markup }),
              () => this.fetchAsInputFile(mediaUrl),
            );
            break;
          }
          case 'voice': {
            const mediaUrl = options.mediaUrl;
            await this.sendWithFileIdCache(
              channel,
              mediaUrl,
              (media) => bot.api.sendVoice(channelUserId, media, { caption: options.text, parse_mode, reply_markup }),
              () => this.fetchAsInputFile(mediaUrl),
            );
            break;
          }
          case 'document': {
            const mediaUrl = options.mediaUrl;
            await this.sendWithFileIdCache(
              channel,
              mediaUrl,
              (media) => bot.api.sendDocument(channelUserId, media, { caption: options.text, parse_mode, reply_markup }),
              () => this.fetchAsInputFile(mediaUrl),
            );
            break;
          }
          case 'video_note': {
            // sendVideoNote не принимает caption вообще (ограничение Bot API — "кружки" не
            // могут иметь подпись) — кнопки уходят вместе с кружком, а текст, если задан,
            // отдельным сообщением следом, иначе он был бы молча потерян.
            // new InputFile(new URL(...)) — принудительная загрузка байт, а не передача
            // ссылки: sendVideoNote не поддерживает HTTP-ссылку в video_note (задокументированное
            // ограничение Bot API).
            // ОТКАТ 2026-07-17: пробовали передавать length/duration явно (вычислив самим
            // ffprobe), решая "видео обрезалось, но всё равно не кружок" — вместо этого
            // получили НОВЫЙ баг: "400 Bad Request: wrong video note length" у реального
            // клиента (видео было честно 1080x1080 по ffprobe). Явно переданное значение,
            // видимо, не всегда совпадает с тем, что сам Telegram вычисляет/ожидает после
            // приёма файла — хуже, чем просто дать Telegram определить самому. Урок:
            // добавление необязательного API-параметра "на всякий случай" без воспроизводимого
            // подтверждения, что он решает проблему, может сломать то, что уже работало.
            const noteUrl = options.mediaUrl;
            await this.sendWithFileIdCache(
              channel,
              noteUrl,
              (media) => bot.api.sendVideoNote(channelUserId, media, { reply_markup }),
              async () => {
                try {
                  const probed = await this.videoProcessing.fetchAndProbe(noteUrl);
                  return new InputFile(probed.buffer);
                } catch (probeError) {
                  this.logger.warn(`video_note fetchAndProbe failed for channel ${channel.id}, falling back to direct URL fetch: ${(probeError as Error).message}`);
                  return new InputFile(new URL(noteUrl));
                }
              },
            );
            if (options.text) {
              // Отдельный try/catch — невалидный HTML в тексте (несбалансированные теги)
              // не должен задним числом считать уже доставленный кружок неотправленным
              // (тот же баг: одно исключение в общем try/catch перечёркивало успех).
              try {
                await bot.api.sendMessage(channelUserId, options.text, { parse_mode });
              } catch (textError) {
                this.logger.warn(`video_note follow-up text failed for channel ${channel.id}: ${(textError as Error).message}`);
              }
            }
            break;
          }
        }
      } else {
        await bot.api.sendMessage(channelUserId, options.text, { parse_mode, reply_markup });
      }

      return { success: true };
    } catch (error) {
      // 403 Forbidden — раньше ЛЮБОЙ 403 трактовался как "пользователь заблокировал бота" и
      // молча (!) звал markBotBlocked без единой строки в логах — баг-репорт пользователя
      // 2026-07-18: клиент помечен заблокировавшим бота, хотя реально не блокировал, и
      // проверить это по логам оказалось невозможно (эта ветка никогда ничего не логировала).
      // У 403 в Bot API есть и другие причины (аккаунт удалён — "user is deactivated",
      // и т.п.), не только реальная блокировка — Telegram всегда даёт точный текст в
      // description, сверяемся с ним, а не считаем любой 403 блокировкой вслепую.
      if (error instanceof GrammyError && error.error_code === 403) {
        const isRealBlock = /blocked/i.test(error.description);
        this.logger.warn(`sendMessage 403 for channel ${channel.id}, user ${channelUserId}: "${error.description}" (isRealBlock=${isRealBlock})`);
        if (isRealBlock) {
          await this.clientsService.markBotBlocked(channelUserId, channel.projectId);
          return { success: false, error: 'Пользователь заблокировал бота' };
        }
        return { success: false, error: error.description };
      }
      const message = (error as Error).message;
      this.logger.error(`sendMessage failed for channel ${channel.id}: ${message}`);
      return { success: false, error: message };
    }
  }

  // Скачивает файл сами и оборачивает в InputFile — принудительная реальная загрузка байт
  // вместо передачи Telegram голой HTTP-ссылки на самостоятельную закачку. Используется для
  // ЛЮБОГО медиа в пушах/сценариях/приветствиях (баг-репорт пользователя 2026-07-18: реальные
  // фото с камеры 6+MB стабильно не проходили через fetch-по-ссылке — Telegram отвечал то
  // "failed to get HTTP URL content", то "wrong type of the web page content", то
  // "WEBPAGE_CURL_FAILED"/"WEBPAGE_MEDIA_EMPTY" в альбоме — разные формулировки одной и той
  // же внутренней проблемы: собственный webpage-фетчер Telegram у него заметно капризнее и
  // строже по лимитам, чем наш собственный 50MB). При ошибке фетча пробрасываем исходную
  // ошибку — пусть внешний catch классифицирует как обычную неудачную отправку.
  // Кеш file_id медиа (2026-10-20). Раньше каждое сообщение рассылки заново скачивало файл с
  // нашего API и заново загружало его байтами в Telegram — рассылка с фото на 3 тыс. человек
  // означала 3 тыс. загрузок одной картинки и ~2 с на сообщение. Telegram после первой загрузки
  // отдаёт file_id, по которому тот же файл отправляется мгновенно. file_id привязан к боту,
  // поэтому ключ включает id бота (первая часть токена).
  private fileIdKey(channel: Channel, url: string): string {
    const botId = channel.tgBotToken?.split(':')[0] ?? channel.id;
    return `tg-file-id:${botId}:${url}`;
  }

  private async getCachedFileId(channel: Channel, url: string): Promise<string | null> {
    try {
      return await this.redis.get(this.fileIdKey(channel, url));
    } catch {
      return null;
    }
  }

  private async rememberFileId(channel: Channel, url: string, fileId: string | undefined): Promise<void> {
    if (!fileId) return;
    try {
      await this.redis.set(this.fileIdKey(channel, url), fileId, 'EX', TG_FILE_ID_TTL_SECONDS);
    } catch {
      // кеш — только ускорение, без него отправка всё равно работает
    }
  }

  private async forgetFileId(channel: Channel, url: string): Promise<void> {
    try {
      await this.redis.del(this.fileIdKey(channel, url));
    } catch {
      // см. rememberFileId
    }
  }

  // 400 на сохранённый file_id (бот сменили, Telegram отозвал id) — повторяем загрузкой файла.
  private isStaleFileIdError(error: unknown): boolean {
    return error instanceof GrammyError && error.error_code === 400 && /file|identifier|wrong type/i.test(error.description);
  }

  private extractFileId(message: unknown): string | undefined {
    const m = message as {
      photo?: { file_id: string }[];
      video?: { file_id: string };
      voice?: { file_id: string };
      document?: { file_id: string };
      video_note?: { file_id: string };
    };
    return m?.photo?.[m.photo.length - 1]?.file_id ?? m?.video?.file_id ?? m?.voice?.file_id ?? m?.document?.file_id ?? m?.video_note?.file_id;
  }

  private async sendWithFileIdCache(
    channel: Channel,
    url: string,
    send: (media: string | InputFile) => Promise<unknown>,
    upload: () => Promise<InputFile>,
  ): Promise<void> {
    const cached = await this.getCachedFileId(channel, url);
    if (cached) {
      try {
        await send(cached);
        return;
      } catch (error) {
        if (!this.isStaleFileIdError(error)) throw error;
        await this.forgetFileId(channel, url);
      }
    }
    const message = await send(await upload());
    await this.rememberFileId(channel, url, this.extractFileId(message));
  }

  private async fetchAsInputFile(url: string): Promise<InputFile> {
    const res = await fetch(url);
    if (!res.ok) throw new Error(`fetchAsInputFile: ${res.status} ${res.statusText} for ${url}`);
    const buffer = Buffer.from(await res.arrayBuffer());
    return new InputFile(buffer);
  }

  async getUserStatus(_channelUserId: string): Promise<UserStatus> {
    // Полноценная проверка через getChatMember требует chatId конкретного канала —
    // версия "по умолчанию доступен" достаточна для текущей фазы; уточняется в 1.6/2.x.
    return { isReachable: true, isSubscribed: true };
  }

  // Вызывается из WebhooksController
  async handleWebhook(channelId: string, update: object): Promise<void> {
    // Запрос пользователя 2026-08-05 (после реального ~20-часового инцидента — Telegram молча
    // перестал слать вебхуки одному боту, пока остальные получали их как обычно, обнаружить
    // получилось только постфактум по логам nginx) — фиксируем сам факт "что-то от Telegram
    // дошло" на КАЖДЫЙ входящий апдейт, до диспетчеризации grammY по типу. Fire-and-forget:
    // ответ Telegram на вебхук не должен ждать лишний DB-запрос, а отсутствие инстанса бота
    // ниже (например сразу после рестарта процесса, до ленивой регидратации) не должно мешать
    // зафиксировать сам факт получения апдейта.
    void this.prisma.channel
      .update({ where: { id: channelId }, data: { lastWebhookAt: new Date() } })
      .catch((error) => this.logger.warn(`lastWebhookAt update failed for channel ${channelId}: ${(error as Error).message}`));

    const bot = this.bots.get(channelId);
    if (!bot) {
      this.logger.warn(`handleWebhook: no bot instance for channel ${channelId}`);
      return;
    }
    await bot.handleUpdate(update as Parameters<Bot['handleUpdate']>[0]);
  }
}
