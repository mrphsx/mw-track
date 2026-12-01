import { BadRequestException, ForbiddenException, Injectable, Logger, NotFoundException } from '@nestjs/common';
import { Permission, Prisma, UserRole } from '@prisma/client';
import { subDays } from 'date-fns';
import { nanoid } from 'nanoid';
import { PrismaService } from '../../prisma/prisma.service';
import { dailyBucketSql, resolveStatsPeriod, projectPeriodWindowsSql } from '../../common/timezone.util';
import { StatsPeriodDto } from '../../common/dto/stats-period.dto';
import { PermissionsService } from '../../common/permissions/permissions.service';
import { formatUserName } from '../../common/user-name.util';
import { AD_SOURCES, AdSource, adSourceSql, hasAdSourceSql, noAdSourceSql } from '../../common/ad-source.util';
import { ChannelsService } from '../channels/channels.service';
import { FunnelConfigService } from '../funnel/funnel-config.service';
import { legacyFunnelConfig, leadStageLabel, parseFunnelConfigInput, resolveFunnelConfig } from '../../common/funnel-config';
import { TelegramPersonalService } from '../channels/providers/telegram-personal.service';
import { LINK_PARAM_KEYS, LINK_PARAM_NAME_REGEX, resolveParamMap } from '../tracking/link-params.const';
import { buildPixelCurlCommand } from '../tracking/curl-command.util';
import { assertCanAccessTeamManagement, assertOperatorAdminScope } from '../team/team-role.util';
import { CreateProjectDto } from './dto/create-project.dto';
import { UpdateProjectDto } from './dto/update-project.dto';
import { PaymentDetailsLogFiltersDto } from './dto/payment-details-log-filters.dto';

const ELEVATED_ROLES: UserRole[] = [UserRole.OWNER, UserRole.ADMIN, UserRole.SUPER_ADMIN];

export interface AggregatedRow {
  clients: number;
  dialogues: number;
  fd: number;
  rd: number;
  revenue: number;
}

const UNATTRIBUTED_KEY = '__none__';

export interface LeaderboardFunnelRow {
  id: string;
  pageViews?: number;
  leads?: number;
  subscribes: number;
  dialogues: number;
  purchases: number;
  revenue: number;
}

@Injectable()
export class ProjectsService {
  private readonly logger = new Logger(ProjectsService.name);

  constructor(
    private prisma: PrismaService,
    private channelsService: ChannelsService,
    private permissionsService: PermissionsService,
    private telegramPersonalService: TelegramPersonalService,
    private funnelConfigService: FunnelConfigService,
  ) {}

  // Воронка проекта (запрос пользователя 2026-10-24) — см. common/funnel-config.ts. connections —
  // что у проекта реально подключено: интерфейс предлагает только осуществимые варианты.
  async getFunnel(id: string, companyId: string) {
    const project = await this.prisma.project.findFirst({
      where: { id, companyId, deletedAt: null },
      select: {
        funnelConfig: true,
        channel: { select: { type: true, tgMode: true, tgDirectTraffic: true, tgChannelId: true, tgBotToken: true, tgSessionEncrypted: true } },
      },
    });
    if (!project) throw new NotFoundException('Проект не найден');
    const channel = project.channel;
    const config = resolveFunnelConfig(project.funnelConfig, channel);
    return {
      config,
      isCustom: project.funnelConfig !== null,
      defaults: legacyFunnelConfig(channel),
      leadLabel: leadStageLabel(config, channel),
      connections: {
        type: channel?.type ?? null,
        mode: channel?.tgMode ?? null,
        hasBot: channel?.type === 'TELEGRAM' && channel.tgMode !== 'PERSONAL_DM' && !!channel.tgBotToken,
        hasChannel: !!channel?.tgChannelId,
        hasPersonal: !!channel?.tgSessionEncrypted,
      },
    };
  }

  // input = null — сбросить к поведению по умолчанию (как до появления настройки).
  async updateFunnel(id: string, companyId: string, input: unknown) {
    await this.findOne(id, companyId);
    const config = input === null ? null : parseFunnelConfigInput(input);
    await this.prisma.project.update({
      where: { id },
      data: { funnelConfig: config === null ? Prisma.DbNull : (config as unknown as Prisma.InputJsonValue) },
    });
    this.funnelConfigService.invalidate(id);
    return this.getFunnel(id, companyId);
  }

  // Проект сам "становится" каналом (1:1 с 2026-07-02) — тип и конфигурация канала
  // запрашиваются один раз тут, никогда не добавляются отдельным шагом позже (см.
  // ChannelsController — там больше нет POST / для создания канала).
  async create(companyId: string, dto: CreateProjectDto) {
    // SubscriptionGuard уже проверил лимит до вызова
    const { project, channel } = await this.prisma.$transaction(async (tx) => {
      const project = await tx.project.create({
        data: {
          companyId,
          name: dto.name,
          description: dto.description,
          publicToken: nanoid(32),
          secretKey: `sk_live_${nanoid(48)}`,
          allowedDomains: dto.allowedDomains || [],
          timezone: dto.timezone,
        },
      });

      const channel = await tx.channel.create({
        data: { projectId: project.id, name: dto.name, ...dto.channel },
      });

      await tx.company.update({
        where: { id: companyId },
        data: { currentProjects: { increment: 1 } },
      });

      return { project, channel };
    });

    // Вне транзакции — initialize() дёргает внешний API (Telegram/360dialog/Meta),
    // не должен держать открытой DB-транзакцию. Ошибка (невалидный токен и т.п.) не должна
    // блокировать создание проекта — tryInitialize сама ловит исключение и пишет
    // lastError/isActive:false, а не бросает (см. ChannelsService.tryInitialize).
    const initializedChannel = await this.channelsService.tryInitialize(channel);

    // Автоимпорт имени — только для Telegram, только когда initialize() реально вернул
    // название (PERSONAL_DM и неудачный initialize() оставляют оба поля пустыми — тогда
    // остаётся fallback-имя, которое ввёл пользователь). WhatsApp/Instagram профиль сейчас
    // не фетчится вообще — вне рамок этой задачи, см. план "Project ↔ Channel: 1:1".
    const fetchedName =
      initializedChannel.type === 'TELEGRAM'
        ? initializedChannel.tgChannelTitle || initializedChannel.tgBotFirstName
        : null;

    if (fetchedName) {
      await this.prisma.channel.update({ where: { id: initializedChannel.id }, data: { name: fetchedName } });
      await this.prisma.project.update({ where: { id: project.id }, data: { name: fetchedName } });
    }

    return this.findOne(project.id, companyId);
  }

  // Список ID доступных проектов без лишних include (запрос пользователя 2026-07-19,
  // глобальный календарь рассылок по всей компании) — тот же elevatedRoles-паттерн, что и
  // findAll ниже и AudienceService.getAccessibleProjectIds (тот держит свою копию, т.к.
  // AudienceModule ходит к ProjectsService через ModuleRef — см. память про циклы импорта;
  // PushesModule импортирует ProjectsModule напрямую, поэтому здесь достаточно публичного
  // метода без обхода).
  // requiredPermission — опционально (запрос пользователя 2026-07-28, per-project права):
  // без него — как раньше, просто членство (используется AudienceService, там нет
  // конкретного ресурса-разрешения). С ним — дополнительно фильтрует по конкретному
  // Permission на каждом проекте (используется PushesCalendarController).
  async getAccessibleProjectIds(companyId: string, userId: string, role: UserRole, requiredPermission?: Permission): Promise<string[]> {
    const projects = await this.prisma.project.findMany({
      where: {
        companyId,
        deletedAt: null,
        ...(ELEVATED_ROLES.includes(role) ? {} : { projectAccess: { some: { userId } } }),
      },
      select: { id: true },
    });
    const ids = projects.map((p) => p.id);
    if (!requiredPermission || ELEVATED_ROLES.includes(role)) return ids;

    const grants = await this.prisma.userPermission.findMany({
      where: { userId, projectId: { in: ids }, permission: requiredPermission },
      select: { projectId: true },
    });
    const grantedIds = new Set(grants.map((g) => g.projectId));
    return ids.filter((id) => grantedIds.has(id));
  }

  // Статистика на главной странице (запрос пользователя 2026-08-06: "нужно на главной странице
  // так же показать какую-то статистику... кассы, клиентов, фд/рд") — впервые компания-wide
  // (не по одному проекту, как ClientsRepository.getProjectStats) и впервые с периодом на самой
  // главной странице. Реализовано прямо здесь (не в ClientsRepository/ClientsModule) намеренно —
  // ClientsModule импортирует ProjectsModule, поэтому обратная зависимость замкнула бы цикл (тот
  // же класс проблемы, что уже задокументирован у forwardRef в projects.module.ts); ProjectsService
  // и так уже держит this.prisma и getAccessibleProjectIds, отдельный модуль не нужен.
  //
  // Часовой пояс: у каждого проекта свой (Project.timezone), а "сегодня"/"вчера" в resolveStatsPeriod
  // считаются по нему для ОДНОГО проекта. Для компании целиком (потенциально много проектов с
  // разными зонами) точная по-проектная граница суток — отдельная, более тяжёлая техника (см.
  // getGlobalScheduledSummary в pushes.service.ts, JOIN Project с AT TIME ZONE на каждой строке).
  // Здесь сознательно упрощено: границы периода считаются ОДИН раз в UTC — 7d/30d от этого не
  // зависят вообще (чистое скользящее окно), "сегодня"/"вчера"/кастом могут отличаться на
  // несколько часов от того, что показала бы страница КОНКРЕТНОГО проекта с ненулевым смещением
  // зоны — приемлемый компромисс для сводной карточки на главной, а не точная посуточная отчётность.
  //
  // revenueProjectIds — отдельный (обычно более узкий) список: STATS_VIEW_REVENUE может быть
  // выдан не на все проекты, где есть STATS_VIEW (тот же принцип частичного зануления денежных
  // полей, что и у ClientsController.stats — см. её комментарий). Клиентские метрики (счётчики)
  // не считаются финансовыми и не зануляются.
  // Расширено 2026-10-14 (запрос пользователя: "изначально за всё время... карточки проектов за
  // выбранный период... топ-5 баеров... блок по источникам ФБ/ТТ"): period не передан = всё
  // время (единственный вызывающий без period — главная Studio при "Всё время"; классика всегда
  // шлёт period). Помимо сводки отдаёт byProject (клиенты/диалоги/ФД/РД/сумма на каждый проект за
  // тот же период), buyers (топ-5) и sources (Facebook/TikTok) — все три считает один хелпер
  // aggregateByClientDimension, поэтому сумма по карточкам и сводка не могут разойтись по
  // определению метрики. scopedBuyerId (переключатель "только свои клиенты" у баера) теперь
  // сужает и всю сводку — раньше главная его игнорировала, хотя страница проекта уважала.
  async getCompanyStats(companyId: string, userId: string, role: UserRole, periodQuery: StatsPeriodDto, scopedBuyerId?: string) {
    const [projectIds, revenueProjectIds, leaderboardProjectIds] = await Promise.all([
      this.getAccessibleProjectIds(companyId, userId, role, Permission.STATS_VIEW),
      this.getAccessibleProjectIds(companyId, userId, role, Permission.STATS_VIEW_REVENUE),
      this.getAccessibleProjectIds(companyId, userId, role, Permission.STATS_VIEW_TEAM_LEADERBOARDS),
    ]);

    const empty = { newClients: 0, unsubscribedClients: 0, botActivatedClients: 0, totalRevenue: 0, totalFd: 0, totalRd: 0, fdRevenue: 0, rdRevenue: 0, projectCount: 0 };
    if (projectIds.length === 0) {
      return { ...empty, byProject: {}, buyers: null, buyersUnattributed: null, sources: [], sourcesUnattributed: null };
    }

    // Каждый проект — в своём часовом поясе (запрос пользователя 2026-10-20): окно периода
    // строится на проект и джойнится по projectId, итог — сумма проектов. Раньше все проекты
    // считались одними сутками по UTC, и «вчера» на главной расходилось со страницей проекта
    // на десятки клиентов у латиноамериканских проектов.
    const windows = projectPeriodWindowsSql(projectIds, periodQuery);
    const buyerScopeSql = scopedBuyerId ? Prisma.sql`AND c."buyerId" = ${scopedBuyerId}` : Prisma.empty;

    const [clientCounts, fdRdRows] = await Promise.all([
      this.prisma.$queryRaw<{ new_clients: bigint; unsubscribed: bigint; bot_activated: bigint }[]>`
        WITH w AS (${windows})
        SELECT
          COUNT(*) FILTER (WHERE c."subscribedAt" >= w.since AND c."subscribedAt" < w.until) as new_clients,
          COUNT(*) FILTER (WHERE c."unsubscribedAt" >= w.since AND c."unsubscribedAt" < w.until) as unsubscribed,
          COUNT(*) FILTER (WHERE c."botActivatedAt" >= w.since AND c."botActivatedAt" < w.until) as bot_activated
        FROM "Client" c
        JOIN w ON w.pid = c."projectId"
        WHERE c."deletedAt" IS NULL ${buyerScopeSql}
      `,
      // ФД/РД по той же ROW_NUMBER()-идиоме, что и ClientsRepository.getProjectStats — "первый/
      // повторный" считается по ВСЕЙ истории покупок клиента (не только за окно), окно
      // применяется уже снаружи. OURS_ONLY — клиент прошёл воронку (subscribedAt не пуст).
      // Выручка = ФД + РД: это то же множество покупок, отдельный aggregate не нужен.
      revenueProjectIds.length > 0
        ? this.prisma.$queryRaw<{ fd_count: bigint; rd_count: bigint; fd_revenue: string | null; rd_revenue: string | null }[]>`
            WITH w AS (${projectPeriodWindowsSql(revenueProjectIds, periodQuery)}),
            ranked AS (
              SELECT pu."projectId", pu."createdAt", pu.amount,
                ROW_NUMBER() OVER (PARTITION BY pu."clientId" ORDER BY pu."createdAt" ASC, pu.id ASC) as rn
              FROM "Purchase" pu
              JOIN "Client" c ON c.id = pu."clientId"
              WHERE pu."projectId" IN (${Prisma.join(revenueProjectIds)}) AND c."subscribedAt" IS NOT NULL AND c."deletedAt" IS NULL ${buyerScopeSql}
            )
            SELECT
              COUNT(*) FILTER (WHERE rn = 1) as fd_count,
              COUNT(*) FILTER (WHERE rn > 1) as rd_count,
              COALESCE(SUM(amount) FILTER (WHERE rn = 1), 0) as fd_revenue,
              COALESCE(SUM(amount) FILTER (WHERE rn > 1), 0) as rd_revenue
            FROM ranked
            JOIN w ON w.pid = ranked."projectId"
            WHERE ranked."createdAt" >= w.since AND ranked."createdAt" < w.until
          `
        : Promise.resolve([]),
    ]);

    const window = { periodQuery, scopedBuyerId };
    const sourceExpr = adSourceSql('c');
    // Топ баеров — только проекты, где выдано STATS_VIEW_TEAM_LEADERBOARDS, и не баеру со
    // "своими клиентами" (то же условие, что у GET .../leaderboards на странице проекта).
    const buyerProjectIds = scopedBuyerId ? [] : leaderboardProjectIds;
    const [byProjectMap, buyerMap, sourceMap] = await Promise.all([
      this.aggregateByClientDimension(Prisma.sql`c."projectId"`, projectIds, revenueProjectIds, window),
      buyerProjectIds.length
        ? this.aggregateByClientDimension(Prisma.sql`c."buyerId"`, buyerProjectIds, revenueProjectIds.filter((id) => buyerProjectIds.includes(id)), window)
        : Promise.resolve(null),
      this.aggregateByClientDimension(sourceExpr, projectIds, revenueProjectIds, window),
    ]);

    let buyers: (AggregatedRow & { buyerId: string; name: string; isDeleted: boolean })[] | null = null;
    if (buyerMap) {
      const top = [...buyerMap.entries()]
        .filter(([key]) => key !== UNATTRIBUTED_KEY)
        .sort(([, a], [, b]) => b.revenue - a.revenue || b.clients - a.clients || b.dialogues - a.dialogues)
        .slice(0, 5);
      const users = await this.prisma.user.findMany({
        where: { id: { in: top.map(([key]) => key) }, companyId },
        select: { id: true, firstName: true, lastName: true, deletedAt: true },
      });
      const byId = new Map(users.map((u) => [u.id, u]));
      buyers = top.map(([buyerId, row]) => {
        const u = byId.get(buyerId);
        return { buyerId, name: u ? formatUserName(u) : 'Некорректный ID баера', isDeleted: !!u?.deletedAt, ...row };
      });
    }

    const zeroRow: AggregatedRow = { clients: 0, dialogues: 0, fd: 0, rd: 0, revenue: 0 };
    const fd = fdRdRows[0];
    const counts = clientCounts[0];
    return {
      newClients: Number(counts?.new_clients ?? 0),
      unsubscribedClients: Number(counts?.unsubscribed ?? 0),
      botActivatedClients: Number(counts?.bot_activated ?? 0),
      totalRevenue: Number(fd?.fd_revenue ?? 0) + Number(fd?.rd_revenue ?? 0),
      totalFd: Number(fd?.fd_count ?? 0),
      totalRd: Number(fd?.rd_count ?? 0),
      fdRevenue: Number(fd?.fd_revenue ?? 0),
      rdRevenue: Number(fd?.rd_revenue ?? 0),
      projectCount: projectIds.length,
      byProject: Object.fromEntries(projectIds.map((id) => [id, byProjectMap.get(id) ?? zeroRow])),
      buyers,
      // «Без баера» / «Без источника» (2026-10-21) — клиенты и покупки без этих меток раньше на
      // главной не показывались нигде, и сумма таблиц не сходилась с итогом.
      buyersUnattributed: buyerMap ? (buyerMap.get(UNATTRIBUTED_KEY) ?? zeroRow) : null,
      sources: AD_SOURCES.map((source) => ({ source, ...(sourceMap.get(source) ?? zeroRow) })),
      sourcesUnattributed: sourceMap.get(UNATTRIBUTED_KEY) ?? zeroRow,
    };
  }

  // Диалог считается так же, как карточка «Диалоги» на странице проекта (totalCrmDialogues):
  // «наш» клиент, подписался не позже первого диалога, первый диалог — в периоде. То же правило
  // во всех воронках топов (2026-10-21).
  // Клиенты/диалоги/ФД/РД/сумма, сгруппированные по одному измерению клиента (проект, баер,
  // источник). Клиенты — Client.subscribedAt в окне, диалоги — Client.firstDialogueAt в окне, оба
  // только "наши" (subscribedAt не пуст). ФД/РД/сумма — покупки в окне только по проектам с
  // STATS_VIEW_REVENUE, "первый/повторный" — по всей истории клиента, как в getProjectStats.
  // dimension — статичный SQL-фрагмент из вызывающего кода, не пользовательский ввод.
  // Все баеры по всем проектам за период (запрос пользователя 2026-11-27: "статистику каждого
  // баера по всем проектам по конкретному периоду — касса, ПДП, диалоги"). Тот же хелпер и те же
  // права, что у топ-5 на главной (STATS_VIEW_TEAM_LEADERBOARDS, деньги — STATS_VIEW_REVENUE),
  // поэтому цифры совпадают с главной и страницами проектов по определению. Ключ измерения —
  // баер|проект: одной парой запросов получаем и итог по баеру, и разбивку по проектам.
  async getCompanyBuyersStats(companyId: string, userId: string, role: UserRole, periodQuery: StatsPeriodDto, scopedBuyerId?: string) {
    // Только владелец компании (запрос пользователя 2026-11-27) — та же явная проверка, что у
    // журнала реквизитов: @Roles() не отличает OWNER от ADMIN (одинаковый ранг).
    if (role !== UserRole.OWNER) throw new ForbiddenException('Страница доступна только владельцу компании');
    if (scopedBuyerId) return { buyers: null, unattributed: null };
    const [leaderboardProjectIds, revenueProjectIds] = await Promise.all([
      this.getAccessibleProjectIds(companyId, userId, role, Permission.STATS_VIEW_TEAM_LEADERBOARDS),
      this.getAccessibleProjectIds(companyId, userId, role, Permission.STATS_VIEW_REVENUE),
    ]);
    if (leaderboardProjectIds.length === 0) return { buyers: null, unattributed: null };

    const map = await this.aggregateByClientDimension(
      Prisma.raw(`COALESCE(c."buyerId", '${UNATTRIBUTED_KEY}') || '|' || c."projectId"`),
      leaderboardProjectIds,
      revenueProjectIds.filter((id) => leaderboardProjectIds.includes(id)),
      { periodQuery },
    );

    const zero = (): AggregatedRow => ({ clients: 0, dialogues: 0, fd: 0, rd: 0, revenue: 0 });
    const add = (into: AggregatedRow, r: AggregatedRow) => {
      into.clients += r.clients;
      into.dialogues += r.dialogues;
      into.fd += r.fd;
      into.rd += r.rd;
      into.revenue += r.revenue;
    };
    const byBuyer = new Map<string, { total: AggregatedRow; projects: Map<string, AggregatedRow> }>();
    for (const [key, row] of map) {
      const sep = key.lastIndexOf('|');
      const buyerId = key.slice(0, sep);
      const projectId = key.slice(sep + 1);
      let b = byBuyer.get(buyerId);
      if (!b) {
        b = { total: zero(), projects: new Map() };
        byBuyer.set(buyerId, b);
      }
      add(b.total, row);
      b.projects.set(projectId, row);
    }

    const projectIds = [...new Set([...byBuyer.values()].flatMap((b) => [...b.projects.keys()]))];
    const buyerIds = [...byBuyer.keys()].filter((id) => id !== UNATTRIBUTED_KEY);
    const [projects, users] = await Promise.all([
      this.prisma.project.findMany({ where: { id: { in: projectIds }, companyId }, select: { id: true, name: true } }),
      this.prisma.user.findMany({
        where: { id: { in: buyerIds }, companyId },
        select: { id: true, firstName: true, lastName: true, email: true, role: true, deletedAt: true },
      }),
    ]);
    const projectName = new Map(projects.map((p) => [p.id, p.name]));
    const userById = new Map(users.map((u) => [u.id, u]));

    const toProjects = (m: Map<string, AggregatedRow>) =>
      [...m.entries()]
        .map(([projectId, row]) => ({ projectId, projectName: projectName.get(projectId) ?? '—', ...row }))
        .sort((a, b) => b.revenue - a.revenue || b.clients - a.clients);

    const buyers = buyerIds
      .map((buyerId) => {
        const b = byBuyer.get(buyerId)!;
        const u = userById.get(buyerId);
        return {
          buyerId,
          name: u ? formatUserName(u) : 'Некорректный ID баера',
          email: u?.email ?? null,
          role: u?.role ?? null,
          isDeleted: !!u?.deletedAt,
          ...b.total,
          projects: toProjects(b.projects),
        };
      })
      .sort((a, b) => b.revenue - a.revenue || b.clients - a.clients || b.dialogues - a.dialogues);

    const none = byBuyer.get(UNATTRIBUTED_KEY);
    return { buyers, unattributed: none ? { ...none.total, projects: toProjects(none.projects) } : null };
  }

  private async aggregateByClientDimension(
    dimension: Prisma.Sql,
    projectIds: string[],
    revenueProjectIds: string[],
    window: { periodQuery: StatsPeriodDto; scopedBuyerId?: string },
  ): Promise<Map<string, AggregatedRow>> {
    const result = new Map<string, AggregatedRow>();
    if (projectIds.length === 0) return result;
    const { periodQuery, scopedBuyerId } = window;
    const buyerSql = scopedBuyerId ? Prisma.sql`AND c."buyerId" = ${scopedBuyerId}` : Prisma.empty;

    const [clientRows, purchaseRows] = await Promise.all([
      this.prisma.$queryRaw<{ key: string | null; clients: bigint; dialogues: bigint }[]>`
        WITH w AS (${projectPeriodWindowsSql(projectIds, periodQuery)})
        SELECT ${dimension} as key,
          COUNT(*) FILTER (WHERE c."subscribedAt" >= w.since AND c."subscribedAt" < w.until) as clients,
          COUNT(*) FILTER (WHERE c."firstDialogueAt" >= w.since AND c."firstDialogueAt" < w.until AND c."subscribedAt" <= c."firstDialogueAt") as dialogues
        FROM "Client" c
        JOIN w ON w.pid = c."projectId"
        WHERE c."deletedAt" IS NULL AND c."subscribedAt" IS NOT NULL ${buyerSql}
          AND ((c."subscribedAt" >= w.since AND c."subscribedAt" < w.until) OR (c."firstDialogueAt" >= w.since AND c."firstDialogueAt" < w.until))
        GROUP BY ${dimension}
      `,
      revenueProjectIds.length
        ? this.prisma.$queryRaw<{ key: string | null; fd: bigint; rd: bigint; revenue: string | null }[]>`
            WITH w AS (${projectPeriodWindowsSql(revenueProjectIds, periodQuery)}),
            ranked AS (
              SELECT pu.amount, pu."createdAt", pu."projectId", ${dimension} as key,
                ROW_NUMBER() OVER (PARTITION BY pu."clientId" ORDER BY pu."createdAt" ASC, pu.id ASC) as rn
              FROM "Purchase" pu
              JOIN "Client" c ON c.id = pu."clientId"
              WHERE pu."projectId" IN (${Prisma.join(revenueProjectIds)}) AND c."subscribedAt" IS NOT NULL AND c."deletedAt" IS NULL ${buyerSql}
            )
            SELECT key,
              COUNT(*) FILTER (WHERE rn = 1) as fd,
              COUNT(*) FILTER (WHERE rn > 1) as rd,
              COALESCE(SUM(amount), 0) as revenue
            FROM ranked
            JOIN w ON w.pid = ranked."projectId"
            WHERE ranked."createdAt" >= w.since AND ranked."createdAt" < w.until
            GROUP BY key
          `
        : Promise.resolve([]),
    ]);

    const row = (key: string) => {
      let r = result.get(key);
      if (!r) {
        r = { clients: 0, dialogues: 0, fd: 0, rd: 0, revenue: 0 };
        result.set(key, r);
      }
      return r;
    };
    // Клиенты без значения измерения (без баера, без источника) — под ключом UNATTRIBUTED_KEY,
    // а не выбрасываются: вызывающий показывает их отдельной строкой.
    for (const r of clientRows) {
      Object.assign(row(r.key ?? UNATTRIBUTED_KEY), { clients: Number(r.clients), dialogues: Number(r.dialogues) });
    }
    for (const r of purchaseRows) {
      Object.assign(row(r.key ?? UNATTRIBUTED_KEY), { fd: Number(r.fd), rd: Number(r.rd), revenue: Number(r.revenue ?? 0) });
    }
    return result;
  }

  async findAll(companyId: string, userId: string, role: UserRole) {
    // OWNER/ADMIN/SUPER_ADMIN видят все проекты компании
    const elevatedRoles: UserRole[] = ELEVATED_ROLES;
    const projects = elevatedRoles.includes(role)
      ? await this.prisma.project.findMany({
          where: { companyId, deletedAt: null },
          include: {
            channel: {
              select: {
                id: true,
                type: true,
                isActive: true,
                tgMode: true,
                tgBotExternal: true,
                tgAvatarFileId: true,
                tgSessionEncrypted: true,
                lastWebhookAt: true,
                tgPersonalLastError: true,
                websiteUrl: true,
                websiteFaviconUrl: true,
                tgBotToken: true,
                tgChannelId: true,
              },
            },
            pixels: { select: { id: true, platform: true, pixelId: true, label: true, isActive: true } },
            _count: { select: { pushes: true, extraBots: { where: { deletedAt: null } } } },
          },
          orderBy: { createdAt: 'desc' },
        })
      : // BUYER/OPERATOR видят только назначенные проекты (ProjectAccess)
        await this.prisma.project.findMany({
          where: { companyId, deletedAt: null, projectAccess: { some: { userId } } },
          include: {
            channel: {
              select: {
                id: true,
                type: true,
                isActive: true,
                tgMode: true,
                tgBotExternal: true,
                tgSessionEncrypted: true,
                lastWebhookAt: true,
                tgPersonalLastError: true,
                tgBotToken: true,
                tgChannelId: true,
              },
            },
            pixels: { select: { id: true, platform: true, pixelId: true, label: true, isActive: true } },
            _count: { select: { pushes: true, extraBots: { where: { deletedAt: null } } } },
          },
          orderBy: { createdAt: 'desc' },
        });

    const metrics = await this.getClientMetricsByProject(projects.map((p) => p.id));
    return projects.map(({ channel: rawChannel, ...p }) => {
      // Токен и id канала нужны только для счётчика подключений на карточке (2026-10-24) — наружу
      // не отдаются.
      const { tgBotToken, tgChannelId, ...channel } = rawChannel ?? ({} as NonNullable<typeof rawChannel>);
      return {
      ...p,
      channel: rawChannel ? this.sanitizeChannel(channel) : null,
      connections: {
        bots: (tgBotToken ? 1 : 0) + p._count.extraBots,
        personal: rawChannel?.tgSessionEncrypted ? 1 : 0,
        channels: tgChannelId ? 1 : 0,
      },
      _count: { ...p._count, clients: metrics.get(p.id)?.total ?? 0 },
      activeClientsCount: metrics.get(p.id)?.active ?? 0,
      // Запрос пользователя 2026-07-28: "покажи количество отписок, за всё время как и
      // клиентов" — та же семантика "ours only", что и total/active выше.
      unsubscribedClientsCount: metrics.get(p.id)?.unsubscribed ?? 0,
      };
    });
  }

  // "Молчащий" вебхук (запрос пользователя 2026-08-05, после реального ~20-часового инцидента —
  // Telegram молча перестал слать вебхуки одному боту, обнаружилось только постфактум по логам
  // nginx, деньги/трафик утекали незаметно) — намеренно щедрый порог: у разных каналов сильно
  // разная частота трафика (от ~15 до ~800+ вебхуков/сутки в проде), при агрессивном пороге
  // низкотрафичные каналы ложно светились бы "сломанными" в спокойные часы. Совсем
  // свежеподключённый канал без единого вебхука пока не считается "молчащим" — это норма, не
  // инцидент.
  //
  // Поднято с 6ч до 12ч 2026-09-03 — живой разбор бейджа у проектов IVAN показал, что 6ч ловил
  // именно ночные затишья у активных каналов (getWebhookInfo подтвердил, что Telegram-регистрация
  // у них была полностью исправна — ложные срабатывания), в то время как реально сломанный канал
  // из того же разбора молчал 40+ часов. 12ч всё ещё намного короче исходного ~20-часового
  // инцидента, но не реагирует на обычные суточные колебания трафика.
  // Публичный с 2026-09-16: тот же порог читает NotificationsEvaluator (оповещение WEBHOOK_STALE),
  // иначе бейдж в интерфейсе и сообщение в Telegram разошлись бы при следующей правке числа.
  static readonly WEBHOOK_STALE_THRESHOLD_MS = 12 * 60 * 60 * 1000;

  // Убираем зашифрованную MTProto-сессию из ответа (тот же приём, что и в
  // ChannelsController.sanitizeChannel) — карточке/странице проекта достаточно знать сам факт
  // подключения личного аккаунта (запрос пользователя 2026-07-21: "значок если добавлен личный
  // аккаунт телеграм"), показывать ciphertext незачем. webhookStale считается лениво прямо
  // здесь, при каждом чтении (тот же приём, что уже даёт tgPersonalConnected — вычисляемое
  // поле, не отдельный сохранённый boolean/cron, в отличие от isActive).
  private sanitizeChannel<T extends { tgSessionEncrypted?: string | null; lastWebhookAt?: Date | null } | null>(channel: T) {
    if (!channel) return channel;
    const { tgSessionEncrypted, ...safe } = channel;
    const webhookStale = !!channel.lastWebhookAt && Date.now() - channel.lastWebhookAt.getTime() > ProjectsService.WEBHOOK_STALE_THRESHOLD_MS;
    return { ...safe, tgPersonalConnected: !!tgSessionEncrypted, webhookStale };
  }

  // Карточка проекта (список проектов + главная страница) раньше считала клиентов иначе,
  // чем страница самого проекта (ClientsRepository.getProjectStats) — там `count({deletedAt:
  // null})` без фильтра по subscribedAt, здесь — с "только наши" (subscribedAt: not null),
  // из-за чего числа расходились (баг-репорт пользователя 2026-07-17: "в карточке проекта
  // пишет другие цифры клиентов и активных клиентов, не как внутри страницы проекта"). Тот
  // же фильтр "ours only", что и в getProjectStats — единый источник правды для обоих мест.
  // "Активировавшие бота" убраны из карточки по запросу пользователя 2026-07-18 ("убери из
  // карточки... добавь внутри страницы проекта") — метрика осталась только в
  // ClientsRepository.getProjectStats (страница проекта).
  private async getClientMetricsByProject(
    projectIds: string[],
  ): Promise<Map<string, { total: number; active: number; unsubscribed: number }>> {
    if (projectIds.length === 0) return new Map();

    const [totalGroups, activeGroups, unsubscribedGroups] = await Promise.all([
      this.prisma.client.groupBy({
        by: ['projectId'],
        where: { projectId: { in: projectIds }, deletedAt: null, subscribedAt: { not: null } },
        _count: true,
      }),
      this.prisma.client.groupBy({
        by: ['projectId'],
        where: { projectId: { in: projectIds }, deletedAt: null, subscribedAt: { not: null }, isBotActive: true },
        _count: true,
      }),
      // unsubscribedAt зарезервирован только за реальными подписчиками через нашу воронку
      // (внешние контакты пишут в externalUnsubscribedAt, см. feedback_external_contact_
      // unsubscribe_tracking) — доп. фильтр subscribedAt: not null тут избыточен, но явный.
      this.prisma.client.groupBy({
        by: ['projectId'],
        where: { projectId: { in: projectIds }, deletedAt: null, subscribedAt: { not: null }, unsubscribedAt: { not: null } },
        _count: true,
      }),
    ]);

    const map = new Map<string, { total: number; active: number; unsubscribed: number }>();
    for (const id of projectIds) map.set(id, { total: 0, active: 0, unsubscribed: 0 });
    for (const g of totalGroups) map.get(g.projectId)!.total = g._count;
    for (const g of activeGroups) map.get(g.projectId)!.active = g._count;
    for (const g of unsubscribedGroups) map.get(g.projectId)!.unsubscribed = g._count;
    return map;
  }

  // Намеренно findFirst с явным companyId в where, а не findUnique по id:
  // PrismaService middleware авто-скоупит только findFirst/findMany/count/aggregate,
  // findUnique он не трогает — использование findUnique здесь дало бы межтенантную утечку.
  async findOne(id: string, companyId: string) {
    const project = await this.prisma.project.findFirst({
      where: { id, companyId, deletedAt: null },
      include: {
        channel: {
          select: {
            id: true,
            type: true,
            isActive: true,
            lastError: true,
            tgMode: true,
            tgBotUsername: true,
            tgChannelUsername: true,
            tgPersonalUsername: true,
            tgBotFirstName: true,
            tgChannelTitle: true,
            tgChannelMembersCount: true,
            tgAvatarFileId: true,
            tgSessionEncrypted: true,
            lastWebhookAt: true,
            tgPersonalLastError: true,
            websiteUrl: true,
            websiteFaviconUrl: true,
          },
        },
        // testEventCode (запрос пользователя 2026-07-29: "проверь ещё раз создание пикселя...
        // чтобы всё работало идеально") — не секрет в том же смысле, что accessToken (обычный
        // короткий отладочный код, и так виден в интерфейсе Meta любому с доступом к аккаунту),
        // отдаём как есть — нужен фронтенду, чтобы показать индикатор "тестовый режим" и дать
        // отредактировать/убрать его перед запуском реальной рекламы (раньше такой возможности
        // не было вообще — единственный способ был удалить пиксель и создать заново).
        // createdBy — запрос пользователя 2026-08-03, показать в UI, кто добавил пиксель.
        pixels: { select: { id: true, platform: true, pixelId: true, label: true, isActive: true, testEventCode: true, shortCode: true, createdBy: { select: { id: true, firstName: true, lastName: true } } } },
        _count: { select: { pushes: true } },
      },
    });
    if (!project) throw new NotFoundException('Проект не найден');

    // Тот же фильтр "ours only" (subscribedAt: not null), что и в findAll/getProjectStats —
    // раньше здесь считались все клиенты без разбора (баг-репорт пользователя 2026-07-17
    // про расхождение цифр карточки/страницы проекта).
    const metrics = await this.getClientMetricsByProject([project.id]);
    return {
      ...project,
      channel: this.sanitizeChannel(project.channel),
      _count: { ...project._count, clients: metrics.get(project.id)?.total ?? 0 },
      activeClientsCount: metrics.get(project.id)?.active ?? 0,
    };
  }

  // Проверка доступа конкретного пользователя к конкретному проекту (Team/роли, запрос
  // пользователя 2026-07-04, Фаза 1) — вызывается из контроллеров, где Buyer/Operator должны
  // быть ограничены только назначенными им проектами (ProjectAccess), в отличие от Owner/
  // Admin/SuperAdmin, у которых доступ ко всем проектам компании без исключений.
  // Точечно применяется в самых используемых ежедневно контроллерах (landings/channels/
  // pushes/clients) — не на все ~99 роутов API сразу, список расширяется по необходимости.
  // requiredPermissions — запрос пользователя 2026-07-28: "чтобы под каждый проект можно было
  // выбрать разрешения, а не общие". Раньше гранулярные права проверял отдельный, JWT-based
  // @RequirePermission/PermissionsGuard (не знал о projectId вообще, права были плоские на
  // пользователя). Теперь право привязано к конкретному проекту (UserPermission.projectId) —
  // единственное место, которое реально ЗНАЕТ, какой проект проверяется на каждом из ~100
  // роутов, это уже существующий assertAccess (либо вызывается напрямую, либо через один из
  // приватных wrapper-методов контроллеров, которые сначала резолвят id ресурса в projectId) —
  // поэтому проверка разрешения переехала сюда же, а не осталась отдельным гвардом. DOMAINS_*
  // сюда НЕ передаются никогда (решение пользователя — домены не привязаны к одному проекту,
  // остаются общим правом на пользователя, см. PermissionsService.hasAnyProjectPermission).
  // allowArchived (запрос пользователя 2026-08-02: "лэндинги удалённого проекта не могу
  // удалить, 404 Проект не найден") — по умолчанию false, поведение всех существующих вызовов
  // не меняется. Нужен там, где действие — уборка/просмотр уже существующих дочерних сущностей
  // архивированного проекта (например, удаление его лендингов), которая не должна упираться в
  // то, что сам проект уже архивирован.
  async assertAccess(
    projectId: string,
    companyId: string,
    userId: string,
    role: UserRole,
    requiredPermissions?: Permission[],
    options?: { allowArchived?: boolean },
  ): Promise<void> {
    if (options?.allowArchived) {
      // Тенантный $use-middleware (prisma.service.ts) безусловно форсирует deletedAt:null на
      // ЛЮБОЙ project.findFirst/findMany внутри активного companyStorage-контекста (то есть
      // всегда, во время обычного HTTP-запроса) — просто не передать deletedAt в where не
      // помогает, middleware затирает его поверх любого переданного значения. В обход —
      // единственное место в проекте, где реально нужно "тот же проект, но не важно,
      // архивирован ли он", поэтому сырой SQL в обход query-builder'а, а не борьба с
      // AsyncLocalStorage-контекстом ради одной проверки существования.
      const rows = await this.prisma.$queryRaw<{ id: string }[]>`
        SELECT id FROM "Project" WHERE id = ${projectId} AND "companyId" = ${companyId} LIMIT 1
      `;
      if (rows.length === 0) throw new NotFoundException('Проект не найден');
    } else {
      await this.findOne(projectId, companyId); // бросит 404, если проект не в этой компании
    }

    if (role === UserRole.OWNER || role === UserRole.ADMIN || role === UserRole.SUPER_ADMIN) return;

    const [access, granted] = await Promise.all([
      this.prisma.projectAccess.findUnique({ where: { userId_projectId: { userId, projectId } } }),
      requiredPermissions?.length
        ? this.prisma.userPermission.findMany({ where: { userId, projectId, permission: { in: requiredPermissions } }, select: { permission: true } })
        : Promise.resolve([]),
    ]);
    if (!access) throw new ForbiddenException('Нет доступа к этому проекту');

    if (requiredPermissions?.length) {
      const grantedSet = new Set(granted.map((g) => g.permission));
      const missing = requiredPermissions.filter((p) => !grantedSet.has(p));
      if (missing.length > 0) throw new ForbiddenException(`Недостаточно прав: ${missing.join(', ')}`);
    }
  }

  // Без авторизации (companyId) — вызывается из публичных tracking-эндпоинтов,
  // где сам токен и есть аутентификация. Контекста AsyncLocalStorage там нет,
  // поэтому deletedAt:null указан явно, а не в надежде на middleware.
  // channel — нужен TrackingController.tgRedirect (см. telegram-link.util.ts), чтобы
  // построить tg://-ссылку без дополнительного запроса.
  async findByPublicToken(publicToken: string) {
    return this.prisma.project.findFirst({
      where: { publicToken, deletedAt: null },
      include: {
        // id/tgChannelId — запрос пользователя 2026-08-31, персональная invite-ссылка на визит
        // (TrackingController.tgRedirect → TelegramProvider.createOneTimeInviteLink нужен
        // полноценный Channel, не только поля для buildTelegramLink). Оба вызова этого метода
        // используют результат только внутри сервера, наружу в HTTP-ответ не отдаётся — расширение
        // select ничего не протекает.
        channel: {
          select: {
            id: true,
            type: true,
            tgMode: true,
            tgBotUsername: true,
            tgChannelUsername: true,
            tgPersonalUsername: true,
            tgInviteLink: true,
            tgChannelId: true,
          },
        },
      },
    });
  }

  async findById(id: string) {
    return this.prisma.project.findFirst({ where: { id, deletedAt: null } });
  }

  async update(id: string, companyId: string, dto: UpdateProjectDto) {
    await this.findOne(id, companyId); // проверка владения + 404

    if (dto.linkParamMap) this.validateLinkParamMap(dto.linkParamMap);

    return this.prisma.project.update({
      where: { id },
      data: dto as Prisma.ProjectUpdateInput,
    });
  }

  // Кастомные имена query-параметров трекинг-ссылки (запрос пользователя 2026-07-04) — только
  // известные семантические ключи и только безопасные для query-строки символы, чтобы ссылку
  // можно было собирать конкатенацией строк без экранирования (см. link-params.const.ts).
  private validateLinkParamMap(map: Record<string, string>): void {
    for (const [key, value] of Object.entries(map)) {
      if (!(LINK_PARAM_KEYS as readonly string[]).includes(key)) {
        throw new BadRequestException(`Неизвестный параметр ссылки: ${key}`);
      }
      if (typeof value !== 'string' || !LINK_PARAM_NAME_REGEX.test(value)) {
        throw new BadRequestException(`Недопустимое имя параметра для "${key}": разрешены только буквы, цифры и подчёркивание`);
      }
    }
  }

  async regenerateTokens(id: string, companyId: string) {
    await this.findOne(id, companyId);

    return this.prisma.project.update({
      where: { id },
      data: {
        publicToken: nanoid(32),
        secretKey: `sk_live_${nanoid(48)}`,
      },
    });
  }

  async archive(id: string, companyId: string) {
    await this.findOne(id, companyId);

    await this.prisma.project.update({
      where: { id },
      data: { deletedAt: new Date(), status: 'ARCHIVED' },
    });

    await this.prisma.company.update({
      where: { id: companyId },
      data: { currentProjects: { decrement: 1 } },
    });

    // Снимаем доступ Buyer/Operator/Оператор-админа к архивированному проекту (баг-репорт
    // пользователя 2026-07-31: "архивировал проект и хотел поменять доступы баеров... Один или
    // несколько проектов не найдены") — ProjectAccess не чистился сам по себе при архивации,
    // но продолжал попадать в форму редактирования участника (вложенный `project: {select}` в
    // TeamService не проходит через tenant-scoping middleware — тот фильтрует только
    // ТОП-уровневые запросы к модели Project, не вложенные include/select у другой модели), и
    // при следующем сохранении assertProjectsBelongToCompany (которая явно фильтрует
    // deletedAt:null) отклоняла весь набор проектов, включая ещё активные. Та же дисциплина
    // очистки, что уже используется в TeamService.update/ProjectsService.removeOperatorFromProject
    // при снятии доступа вручную — здесь просто применяется автоматически при архивации.
    await this.prisma.$transaction([
      this.prisma.projectAccess.deleteMany({ where: { projectId: id } }),
      this.prisma.userPermission.deleteMany({ where: { projectId: id } }),
    ]);

    // Отключаем канал/бота/личный аккаунт (реальный инцидент 2026-08-05: архивированный проект
    // держал живой Telegram-бот с зарегистрированным вебхуком; тот же токен бота позже
    // переиспользовали в новом проекте — Telegram позволяет боту только ОДНУ активную
    // вебхук-ссылку разом, и она осталась висеть на уже архивированном, невидимом проекте.
    // Реальный трафик/деньги новой заявки утекали туда, в CRM ничего не появлялось). Раньше
    // Channel.isActive при архивации проекта не трогался вообще — теперь архивация каскадно
    // отключает и бот-вебхук (ChannelsService.deactivate — тот же метод, что и ручное
    // отключение канала в настройках, вызывает bot.api.deleteWebhook()), и личный MTProto-
    // аккаунт (TelegramPersonalService.disconnect — LogOut + очистка сессии), если они были
    // подключены. Best-effort: ошибка здесь не должна блокировать саму архивацию (проект уже
    // помечен ARCHIVED выше) — канал, к которому Telegram недоступен, всё равно достаточно
    // безопасно оставить как есть, залогировав предупреждение.
    const channel = await this.prisma.channel.findFirst({ where: { projectId: id } });
    if (channel) {
      try {
        if (channel.type === 'TELEGRAM' && channel.tgSessionEncrypted) {
          await this.telegramPersonalService.disconnect(channel);
        }
        if (channel.isActive) {
          await this.channelsService.deactivate(channel.id, companyId);
        }
      } catch (error) {
        // best-effort — сам факт архивации проекта важнее, чем гарантированная отписка от
        // Telegram (если бот уже недоступен/токен отозван, deleteWebhook и так ни на что не
        // повлияет).
        this.logger.warn(`Не удалось отключить канал ${channel.id} при архивации проекта ${id}: ${(error as Error).message}`);
      }
    }
  }

  async getSnippet(id: string, companyId: string) {
    const project = await this.findOne(id, companyId);
    const apiUrl = `${process.env.API_URL}/api/v1`;

    // data-api-url обязателен: track.js хостится на отдельном CDN-домене (apps/sdk,
    // см. CDN_URL), а не на одном origin с API — без него browser.ts не знает, куда стучаться.
    // data-param-map (запрос пользователя 2026-09-04: "лэндинг на стороне клиента... нужно
    // сделать чтобы можно было интегрировать") — без него SDK на внешней странице клиента не
    // знал бы, под каким именем искать ad_id/campaign_id/buyerRef/pixelId в
    // window.location.search, если в проекте настроены нестандартные имена параметров
    // (resolveParamMap уже возвращает полную карту — дефолты + переопределения проекта, тот же
    // источник правды, что и у серверного рендера лендингов).
    const paramMapAttr = JSON.stringify(resolveParamMap(project.linkParamMap)).replace(/"/g, '&quot;');
    const snippet = `<!-- TrafficCRM Tracking -->
<script src="${process.env.CDN_URL}/track.js"
        data-project-id="${project.publicToken}"
        data-api-url="${apiUrl}"
        data-param-map="${paramMapAttr}"
        async>
</script>`;

    // Раньше здесь был пример "npm install @trafficcrm/sdk" — реального пакета с этим именем
    // в npm-реестре никогда не было (apps/sdk/src/index.ts собирается только в CDN-бандл
    // track.js для браузера, на npm никогда не публиковался). Внешний разработчик, у которого
    // `npm install` закономерно падал с 404, не имел рабочего образца и пытался угадать схему
    // авторизации сам (Bearer/X-API-Key/query-параметр — ни один не существует) вместо реальной
    // X-Signature/X-Timestamp HMAC-подписи (баг найден по фидбэку 2026-09-03). Теперь пример —
    // самодостаточный код без единой зависимости (Node 18+ имеет встроенные fetch/crypto),
    // копипаст-рабочий и зеркалящий тот же контракт, что PHP/Python-примеры ниже.
    const apiExample = `// Server-side (Node.js 18+, без npm-пакетов — только встроенные fetch/crypto)
const crypto = require('crypto');

const projectId = '${project.id}';
const secretKey = '${project.secretKey}'; // KEEP SECRET!
const apiUrl = '${apiUrl}';

async function trackPurchase(amount, currency, data) {
  const timestamp = Date.now().toString();
  const body = JSON.stringify({ eventName: 'Purchase', value: amount, currency, ...data });
  const signature = 'sha256=' + crypto.createHmac('sha256', secretKey)
    .update(\`\${timestamp}.\${body}\`)
    .digest('hex');

  const res = await fetch(\`\${apiUrl}/track/server/\${projectId}/event\`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'X-Signature': signature,
      'X-Timestamp': timestamp,
    },
    body,
  });
  return res.json(); // { eventId: '...' }
}

// Вызов после подтверждения оплаты:
await trackPurchase(99.00, 'USD', {
  orderId: 'order_123',
  email: customer.email,
  // Только для проектов типа "Обычный сайт": id посетителя из window.tcrm.getVisitorId() —
  // передайте его со своего фронтенда на бэкенд (скрытым полем формы и т.п.), чтобы покупка
  // привязалась к тому же клиенту, что и его предыдущие просмотры страниц.
  visitorId: req.body.visitorId,
});`;

    // REST напрямую (без npm-пакета) — для языков без отдельного SDK. Подпись и
    // формат тела зеркалят apps/api/src/modules/tracking/tracking.controller.ts
    // (trackServerEvent) ровно — это рабочий, проверенный живым тестом контракт.
    const phpExample = `<?php
$secretKey = '${project.secretKey}'; // KEEP SECRET!
$projectId = '${project.id}';
$timestamp = (string)(round(microtime(true) * 1000));

$body = json_encode([
    'eventName' => 'Purchase',
    'value' => 99.00,
    'currency' => 'USD',
    'orderId' => 'order_123',
    // Только для "Обычного сайта": id посетителя из window.tcrm.getVisitorId() на фронте
    'visitorId' => $_POST['visitorId'] ?? null,
]);

$signature = 'sha256=' . hash_hmac('sha256', $timestamp . '.' . $body, $secretKey);

$ch = curl_init('${apiUrl}/track/server/' . $projectId . '/event');
curl_setopt_array($ch, [
    CURLOPT_POST => true,
    CURLOPT_POSTFIELDS => $body,
    CURLOPT_HTTPHEADER => [
        'Content-Type: application/json',
        "X-Signature: {$signature}",
        "X-Timestamp: {$timestamp}",
    ],
]);
curl_exec($ch);`;

    const pythonExample = `import hmac, hashlib, json, time, requests

secret_key = '${project.secretKey}'  # KEEP SECRET!
project_id = '${project.id}'
timestamp = str(int(time.time() * 1000))

body = json.dumps({
    'eventName': 'Purchase',
    'value': 99.00,
    'currency': 'USD',
    'orderId': 'order_123',
    # Только для "Обычного сайта": id посетителя из window.tcrm.getVisitorId() на фронте
    'visitorId': request.form.get('visitorId'),
})

signature = 'sha256=' + hmac.new(
    secret_key.encode(),
    f'{timestamp}.{body}'.encode(),
    hashlib.sha256,
).hexdigest()

requests.post(
    '${apiUrl}/track/server/' + project_id + '/event',
    headers={
        'Content-Type': 'application/json',
        'X-Signature': signature,
        'X-Timestamp': timestamp,
    },
    data=body,
)`;

    return { snippet, apiExample, phpExample, pythonExample, publicToken: project.publicToken };
  }

  async getOverview(id: string, companyId: string, days = 30) {
    const project = await this.findOne(id, companyId); // проверка владения + 404
    const since = subDays(new Date(), days);
    // Часовой пояс проекта (запрос пользователя 2026-07-04) — "сутки" на графике событий
    // считаются по нему, не по UTC, см. common/timezone.util.ts.
    const eventBucket = dailyBucketSql('eventTime', project.timezone);

    const [totalClients, newClients, totalRevenue, eventsByDay] = await Promise.all([
      this.prisma.client.count({ where: { projectId: id, deletedAt: null } }),

      this.prisma.client.count({
        where: { projectId: id, deletedAt: null, createdAt: { gte: since } },
      }),

      this.prisma.purchase.aggregate({
        where: { projectId: id },
        _sum: { amount: true },
      }),

      // ::int — Postgres COUNT(*) иначе возвращает bigint, а JSON.stringify не умеет
      // сериализовать BigInt (падало 500-кой "Do not know how to serialize a BigInt",
      // найдено при проверке багрепорта про число подписчиков 2026-07-03). Число событий
      // в проекте за день никогда не подойдёт к переполнению int4.
      this.prisma.$queryRaw`
        SELECT
          ${eventBucket} as date,
          "eventName",
          COUNT(*)::int as count
        FROM "TrackingEvent"
        WHERE "projectId" = ${id}
          AND "eventTime" >= ${since}
        GROUP BY date, "eventName"
        ORDER BY date ASC
      `,
    ]);

    return {
      totalClients,
      newClients,
      totalRevenue: totalRevenue._sum.amount || 0,
      eventsByDay,
    };
  }

  // Разбивка по рекламе/кампании (запрос пользователя 2026-07-04, трекинг-ссылки лендинга
  // "получить ссылку" с ad_id/campaign_id из макросов Facebook/TikTok) — те же 5 стадий, что
  // ClientsRepository.getConversionFunnel, с доп. фильтром по campaignId/adId. PageView/Lead/
  // Purchase считаются по TrackingEvent, Subscribe/Dialogue — по колонкам Client (тот же
  // паттерн, каким уже чинили задвоенный счёт Subscribe, см. память
  // feedback_conversion_funnel_subscribe_bug — только эти два события пишутся в двух местах
  // и рискуют задвоиться, Purchase так не пишется, поэтому остаётся TrackingEvent-based, как
  // и в самой воронке).
  // buyerId (запрос пользователя 2026-08-03, "только своя стата") — комбинации кампании и все
  // метрики внутри цикла ниже скоупятся: без этого скоуп-баер видел бы чужие кампании с честными
  // нулями по всем полям, а не своих.
  // Группировка ПО КАМПАНИИ, не по кампания+объявление (запрос пользователя 2026-08-04:
  // "должен показывать только имя кампании, не все объявления") — раньше одна кампания с
  // несколькими объявлениями превращалась в N строк, что на практике читалось как "слишком
  // много строк, не видно общей картины по кампании". adId/adName полностью убраны из
  // discovery/scope/ответа этого метода — единственные два потребителя (classic/Studio
  // страница проекта) больше нигде их не используют.
  async getAdBreakdown(id: string, companyId: string, periodQuery: StatsPeriodDto, buyerId?: string) {
    const project = await this.findOne(id, companyId); // проверка владения + 404
    const { since, until } = await resolveStatsPeriod(this.prisma, project.timezone, periodQuery);
    const buyerWhere = buyerId ? { buyerId } : {};

    const [eventCampaigns, clientCampaigns] = await Promise.all([
      this.prisma.trackingEvent.findMany({
        where: { projectId: id, campaignId: { not: null }, ...buyerWhere },
        select: { campaignId: true, campaignName: true },
        distinct: ['campaignId'],
      }),
      this.prisma.client.findMany({
        where: { projectId: id, deletedAt: null, campaignId: { not: null }, ...buyerWhere },
        select: { campaignId: true, campaignName: true },
        distinct: ['campaignId'],
      }),
    ]);

    const campaigns = new Map<string, { campaignId: string; campaignName: string | null }>();
    for (const c of [...eventCampaigns, ...clientCampaigns]) {
      if (!campaigns.has(c.campaignId!)) campaigns.set(c.campaignId!, c as { campaignId: string; campaignName: string | null });
    }

    const breakdown = await Promise.all(
      Array.from(campaigns.values()).map(async (campaign) => {
        // buyerId в scope покрывает разом trackingEvent.count (PageView/Lead/Purchase) и
        // client.count (subscribes) — обе модели несут свою колонку buyerId напрямую.
        const scope = { campaignId: campaign.campaignId, ...buyerWhere };
        const [pageViews, leads, subscribes, dialogueRows, purchases] = await Promise.all([
          this.prisma.trackingEvent.count({ where: { projectId: id, eventName: 'PageView', createdAt: { gte: since, lt: until }, ...scope } }),
          this.prisma.trackingEvent.count({ where: { projectId: id, eventName: 'Lead', createdAt: { gte: since, lt: until }, ...scope } }),
          this.prisma.client.count({ where: { projectId: id, deletedAt: null, subscribedAt: { gte: since, lt: until }, ...scope } }),
          // CRM-диалог, не любой (тот же баг/фикс, что и в ClientsRepository.getConversionFunnel
          // — см. комментарий там) — здесь campaignId уже сам по себе отсекает большинство
          // холодных контактов (у них обычно нет campaignId, он появляется только через
          // трекинг-ссылку лендинга), но не все: клиент мог посетить лендинг с рекламной
          // меткой, так и не подписаться, и потом написать боту напрямую.
          this.prisma.$queryRaw<{ count: bigint }[]>`
            SELECT COUNT(*) as count
            FROM "Client"
            WHERE "projectId" = ${id}
              AND "deletedAt" IS NULL
              AND "campaignId" = ${campaign.campaignId}
              AND "firstDialogueAt" >= ${since}
              AND "firstDialogueAt" < ${until}
              AND "subscribedAt" IS NOT NULL
              AND "subscribedAt" <= "firstDialogueAt"
              ${buyerId ? Prisma.sql`AND "buyerId" = ${buyerId}` : Prisma.empty}
          `,
          // Из таблицы Purchase, не TrackingEvent(eventName='Purchase') — тот же класс правки,
          // что и getEventColumnFunnel.subscribes/dialogues чуть ниже (баг-репорт пользователя
          // 2026-08-09, проверка "других ТОП-метрик на сходство данных"): трекинг-событие и
          // реальная запись покупки создаются раздельно, событие может задвоиться или не
          // совпасть по времени с самой покупкой — Purchase-таблица остаётся единственным
          // источником истины для факта покупки, как и everywhere else в этом файле.
          this.prisma.purchase.count({
            where: {
              projectId: id,
              createdAt: { gte: since, lt: until },
              // Только «наши» клиенты — как итог проекта и топы (2026-10-21).
              client: { campaignId: campaign.campaignId, deletedAt: null, subscribedAt: { not: null }, ...buyerWhere },
            },
          }),
        ]);
        const dialogues = Number(dialogueRows[0]?.count ?? 0);

        return {
          campaignId: campaign.campaignId,
          campaignName: campaign.campaignName,
          pageViews,
          leads,
          subscribes,
          dialogues,
          purchases,
          cr: pageViews ? Math.round((purchases / pageViews) * 100 * 10) / 10 : 0,
        };
      }),
    );

    return breakdown.sort((a, b) => b.pageViews - a.pageViews);
  }

  // Топ-5 лидербордов на обзоре проекта (запрос пользователя 2026-07-17: "топ баеров, топ
  // пикселей, топ лэндингов, топ кампаний") — все 4 в одном эндпоинте, чтобы страница делала
  // один запрос вместо четырёх. buyers/campaigns считаются join'ом Client->Purchase (тот же
  // паттерн, что TeamService.getBuyerAnalytics уже использует для компании целиком, здесь —
  // в рамках одного проекта + с периодом); landings — join Landing->Client->Purchase;
  // pixels — по TrackingEvent.pixelId by conversions (без revenue: Purchase не хранит pixelId,
  // а парсить сумму из TrackingEvent.payload ради лидерборда избыточно).
  // Багфикс 2026-07-28 (баг-репорт пользователя: "есть человек пришедший с пикселя, но в топ
  // пикселей этого пикселя нет"). Причина: "buyers" и "pixels" считались через
  // groupBy/INNER-JOIN НАЧИНАЯ С Purchase — если у баера/пикселя ещё ни одной покупки, строка
  // в результате вообще не появляется, независимо от того, сколько у него реальных подписанных
  // клиентов. "landings" и "campaigns" уже были устроены правильно — LEFT JOIN, начиная с самой
  // сущности (Landing/Client.campaignId), поэтому 0 revenue/подписчиков не прячет строку целиком.
  // buyers/pixels переписаны на тот же LEFT-JOIN-от-сущности паттерн. Заодно "campaigns.clients"
  // считался БЕЗ фильтра по периоду (в отличие от landings.subscribers, который period-scoped) —
  // теперь везде одинаково: "clients"/"subscribers" = новые подписчики ИМЕННО за period, а не
  // все подписчики за всё время.
  // buyerId (запрос пользователя 2026-08-03, "только своя стата") — скоупит pixels/landings/
  // campaigns на клиентов ИМЕННО этого баера ("какие из МОИХ лендингов/пикселей/кампаний
  // конвертят лучше" — реально полезная информация, не заглушка). "buyers" (ранжирование ПРОТИВ
  // других баеров) при активном скоупе всегда обнуляется контроллером — см.
  // ProjectsController.getLeaderboards — ранжировать одного человека относительно самого себя
  // бессмысленно, поэтому здесь она считается как обычно (просто не используется в этом случае).
  async getLeaderboards(id: string, companyId: string, periodQuery: StatsPeriodDto, buyerId?: string) {
    const project = await this.findOne(id, companyId); // проверка владения + 404
    const { since, until } = await resolveStatsPeriod(this.prisma, project.timezone, periodQuery);
    const buyerFilterSql = buyerId ? Prisma.sql`AND c."buyerId" = ${buyerId}` : Prisma.empty;

    const [buyerRows, users, pixelRows, landingRows, campaignRows, sourceRows, [unattributed]] = await Promise.all([
      this.prisma.$queryRaw<{ buyerId: string; clients: bigint; revenue: string | null }[]>`
        SELECT c."buyerId",
          COUNT(DISTINCT c.id) FILTER (WHERE c."subscribedAt" >= ${since} AND c."subscribedAt" < ${until}) as clients,
          COALESCE(SUM(p.amount) FILTER (WHERE p."createdAt" >= ${since} AND p."createdAt" < ${until}), 0) as revenue
        FROM "Client" c
        LEFT JOIN "Purchase" p ON p."clientId" = c.id AND c."subscribedAt" IS NOT NULL
        WHERE c."projectId" = ${id} AND c."deletedAt" IS NULL AND c."buyerId" IS NOT NULL
        GROUP BY c."buyerId"
        ORDER BY revenue DESC, clients DESC
        LIMIT 5
      `,
      // deletedAt: true (запрос пользователя 2026-08-19: "показывает удалённых пользователей,
      // так и должно быть, но лучше показать красным + подсказка") — без deletedAt: null в where
      // намеренно (см. ниже, буер мог быть уволен, но исторические клиенты/выручка на нём должны
      // остаться видны, не пропасть молча в "Удалённый пользователь" — тот фолбэк только для
      // случая, когда buyerId вообще не резолвится ни в какого пользователя компании).
      this.prisma.user.findMany({ where: { companyId }, select: { id: true, firstName: true, lastName: true, deletedAt: true } }),
      this.prisma.$queryRaw<{ pixelId: string; label: string | null; platform: string; clients: bigint; revenue: string | null }[]>`
        SELECT tp.id as "pixelId", tp.label, tp.platform,
          COUNT(DISTINCT c.id) FILTER (WHERE c."subscribedAt" >= ${since} AND c."subscribedAt" < ${until}) as clients,
          COALESCE(SUM(p.amount) FILTER (WHERE p."createdAt" >= ${since} AND p."createdAt" < ${until}), 0) as revenue
        FROM "TrackingPixel" tp
        LEFT JOIN "Client" c ON c."pixelId" = tp.id AND c."deletedAt" IS NULL ${buyerFilterSql}
        LEFT JOIN "Purchase" p ON p."clientId" = c.id AND c."subscribedAt" IS NOT NULL
        WHERE tp."projectId" = ${id}
        GROUP BY tp.id, tp.label, tp.platform
        ORDER BY revenue DESC, clients DESC
        LIMIT 5
      `,
      this.prisma.$queryRaw<{ landing_id: string; name: string; subscribers: bigint; revenue: string | null }[]>`
        SELECT l.id as landing_id, l.name,
          COUNT(DISTINCT c.id) FILTER (WHERE c."subscribedAt" >= ${since} AND c."subscribedAt" < ${until}) as subscribers,
          COALESCE(SUM(p.amount) FILTER (WHERE p."createdAt" >= ${since} AND p."createdAt" < ${until}), 0) as revenue
        FROM "Landing" l
        LEFT JOIN "Client" c ON c."landingId" = l.id AND c."deletedAt" IS NULL ${buyerFilterSql}
        LEFT JOIN "Purchase" p ON p."clientId" = c.id AND c."subscribedAt" IS NOT NULL
        WHERE l."projectId" = ${id} AND l."deletedAt" IS NULL
        GROUP BY l.id, l.name
        ORDER BY revenue DESC, subscribers DESC
        LIMIT 5
      `,
      this.prisma.$queryRaw<{ campaignId: string; campaignName: string | null; clients: bigint; revenue: string | null }[]>`
        SELECT c."campaignId", MAX(c."campaignName") as "campaignName",
          COUNT(DISTINCT c.id) FILTER (WHERE c."subscribedAt" >= ${since} AND c."subscribedAt" < ${until}) as clients,
          COALESCE(SUM(p.amount) FILTER (WHERE p."createdAt" >= ${since} AND p."createdAt" < ${until}), 0) as revenue
        FROM "Client" c
        LEFT JOIN "Purchase" p ON p."clientId" = c.id AND c."subscribedAt" IS NOT NULL
        WHERE c."projectId" = ${id} AND c."deletedAt" IS NULL AND c."campaignId" IS NOT NULL
          ${buyerFilterSql}
        GROUP BY c."campaignId"
        ORDER BY revenue DESC, clients DESC
        LIMIT 5
      `,
      // Топ источников — Facebook/TikTok (запрос пользователя 2026-08-18) — та же форма, что и
      // campaigns выше (нет отдельной сущности-таблицы, группируем прямо по Client), source —
      // производное выражение от fbclid/ttclid (тот же критерий, что уже использует
      // ClientsService.buildClientFilterWhere для adSource-фильтра на странице клиентов), не
      // реальная колонка — поэтому GROUP BY по CASE-выражению, а не по имени столбца.
      this.prisma.$queryRaw<{ source: string; clients: bigint; revenue: string | null }[]>`
        SELECT
          ${adSourceSql('c')} as source,
          COUNT(DISTINCT c.id) FILTER (WHERE c."subscribedAt" >= ${since} AND c."subscribedAt" < ${until}) as clients,
          COALESCE(SUM(p.amount) FILTER (WHERE p."createdAt" >= ${since} AND p."createdAt" < ${until}), 0) as revenue
        FROM "Client" c
        LEFT JOIN "Purchase" p ON p."clientId" = c.id AND c."subscribedAt" IS NOT NULL
        WHERE c."projectId" = ${id} AND c."deletedAt" IS NULL
          AND ${hasAdSourceSql('c')}
          ${buyerFilterSql}
        GROUP BY ${adSourceSql('c')}
        ORDER BY revenue DESC, clients DESC
        LIMIT 5
      `,
      // "Без баера"/"Без пикселя"/"Без кампании" (запрос пользователя 2026-08-09, проект ROLANDO
      // ACUNA: "за сегодня пишет 104 клиента а в списке топ баеров только один баер у которого
      // 27 клиентов, где остальные клиенты???") — buyerRows/pixelRows/campaignRows выше НАМЕРЕННО
      // исключают клиентов без атрибуции (WHERE ... IS NOT NULL) — ранжировать "неизвестно кого"
      // против реальных баеров/пикселей/кампаний бессмысленно, это осознанное поведение (тот же
      // принцип, что уже применяет TeamService.getBuyerAnalytics для company-wide версии этого
      // же лидерборда, см. её "unattributed"). Но на странице проекта такого явного "остатка" не
      // было вообще — 77 из 104 клиентов молча пропадали из виду, что и вызвало баг-репорт: они
      // никуда не делись, у них просто нет привязки к баеру/пикселю/кампании (органика/прямые
      // переходы/старые интеграции без меток). Один общий запрос считает остаток по всем трём
      // категориям сразу, чтобы не платить 3 отдельных похода в БД.
      this.prisma.$queryRaw<
        {
          buyersClients: bigint;
          buyersRevenue: string | null;
          pixelsClients: bigint;
          pixelsRevenue: string | null;
          campaignsClients: bigint;
          campaignsRevenue: string | null;
          sourcesClients: bigint;
          sourcesRevenue: string | null;
          landingsClients: bigint;
          landingsRevenue: string | null;
        }[]
      >`
        SELECT
          COUNT(DISTINCT c.id) FILTER (WHERE c."buyerId" IS NULL AND c."subscribedAt" >= ${since} AND c."subscribedAt" < ${until}) as "buyersClients",
          COALESCE(SUM(p.amount) FILTER (WHERE c."buyerId" IS NULL AND p."createdAt" >= ${since} AND p."createdAt" < ${until}), 0) as "buyersRevenue",
          COUNT(DISTINCT c.id) FILTER (WHERE c."pixelId" IS NULL AND c."subscribedAt" >= ${since} AND c."subscribedAt" < ${until} ${buyerFilterSql}) as "pixelsClients",
          COALESCE(SUM(p.amount) FILTER (WHERE c."pixelId" IS NULL AND p."createdAt" >= ${since} AND p."createdAt" < ${until} ${buyerFilterSql}), 0) as "pixelsRevenue",
          COUNT(DISTINCT c.id) FILTER (WHERE c."campaignId" IS NULL AND c."subscribedAt" >= ${since} AND c."subscribedAt" < ${until} ${buyerFilterSql}) as "campaignsClients",
          COALESCE(SUM(p.amount) FILTER (WHERE c."campaignId" IS NULL AND p."createdAt" >= ${since} AND p."createdAt" < ${until} ${buyerFilterSql}), 0) as "campaignsRevenue",
          COUNT(DISTINCT c.id) FILTER (WHERE ${noAdSourceSql('c')} AND c."subscribedAt" >= ${since} AND c."subscribedAt" < ${until} ${buyerFilterSql}) as "sourcesClients",
          COALESCE(SUM(p.amount) FILTER (WHERE ${noAdSourceSql('c')} AND p."createdAt" >= ${since} AND p."createdAt" < ${until} ${buyerFilterSql}), 0) as "sourcesRevenue",
          COUNT(DISTINCT c.id) FILTER (WHERE (c."landingId" IS NULL OR NOT EXISTS (SELECT 1 FROM "Landing" lx WHERE lx.id = c."landingId" AND lx."projectId" = ${id} AND lx."deletedAt" IS NULL)) AND c."subscribedAt" >= ${since} AND c."subscribedAt" < ${until} ${buyerFilterSql}) as "landingsClients",
          COALESCE(SUM(p.amount) FILTER (WHERE (c."landingId" IS NULL OR NOT EXISTS (SELECT 1 FROM "Landing" lx WHERE lx.id = c."landingId" AND lx."projectId" = ${id} AND lx."deletedAt" IS NULL)) AND p."createdAt" >= ${since} AND p."createdAt" < ${until} ${buyerFilterSql}), 0) as "landingsRevenue"
        FROM "Client" c
        LEFT JOIN "Purchase" p ON p."clientId" = c.id AND c."subscribedAt" IS NOT NULL
        WHERE c."projectId" = ${id} AND c."deletedAt" IS NULL
      `,
    ]);

    const usersById = new Map(users.map((u) => [u.id, u]));

    return {
      buyers: buyerRows.map((r) => {
        const user = usersById.get(r.buyerId);
        return {
          buyerId: r.buyerId,
          // "Удалённый пользователь" — вводящая в заблуждение подпись для этого случая (баг-
          // репорт пользователя 2026-08-20, живой пример): раз usersById строится БЕЗ фильтра
          // deletedAt (см. выше), сюда попадает user===undefined ТОЛЬКО когда buyerId вообще не
          // совпал ни с одним пользователем компании — а это на практике не "баера уволили", а
          // испорченное/усечённое значение (найден и исправлен отдельный баг-репорт того же
          // дня — см. buildTrackedLink в apps/web/src/lib/landings.ts, buyerRef мог обрезаться
          // Facebook при подстановке длинных макросов, т.к. стоял последним параметром ссылки).
          // Настоящий удалённый баер теперь корректно находится (usersById его видит) и красится
          // красным ниже через isDeleted — этот фолбэк остаётся только для действительно битых id.
          name: user ? formatUserName(user) : 'Некорректный ID баера',
          // isDeleted — сотрудник удалён (User.deletedAt), но у него остались реальные
          // клиенты/выручка в истории проекта, поэтому он не должен пропадать из топа, только
          // визуально помечаться (фронт красит имя красным + подсказка при наведении).
          isDeleted: !!user?.deletedAt,
          clients: Number(r.clients),
          revenue: Number(r.revenue || 0),
        };
      }),
      pixels: pixelRows.map((r) => ({
        pixelId: r.pixelId,
        label: r.label || r.platform,
        clients: Number(r.clients),
        revenue: Number(r.revenue || 0),
      })),
      landings: landingRows.map((r) => ({
        landingId: r.landing_id,
        name: r.name,
        subscribers: Number(r.subscribers),
        revenue: Number(r.revenue || 0),
      })),
      campaigns: campaignRows.map((r) => ({
        campaignId: r.campaignId,
        campaignName: r.campaignName,
        clients: Number(r.clients),
        revenue: Number(r.revenue || 0),
      })),
      // Топ источников — Facebook/TikTok (запрос пользователя 2026-08-18). source — сырое
      // 'FACEBOOK'/'TIKTOK' (тот же формат, что уже принимает ClientFiltersDto.adSource),
      // подпись под конкретную платформу — на фронте, тем же паттерном, что channelType→"TG".
      sources: sourceRows.map((r) => ({
        source: r.source as AdSource,
        clients: Number(r.clients),
        revenue: Number(r.revenue || 0),
      })),
      buyersUnattributed: { clients: Number(unattributed?.buyersClients ?? 0), revenue: Number(unattributed?.buyersRevenue ?? 0) },
      pixelsUnattributed: { clients: Number(unattributed?.pixelsClients ?? 0), revenue: Number(unattributed?.pixelsRevenue ?? 0) },
      campaignsUnattributed: { clients: Number(unattributed?.campaignsClients ?? 0), revenue: Number(unattributed?.campaignsRevenue ?? 0) },
      sourcesUnattributed: { clients: Number(unattributed?.sourcesClients ?? 0), revenue: Number(unattributed?.sourcesRevenue ?? 0) },
      // Клиенты без лендинга или с удалённого лендинга (2026-10-21): без этой строки сумма по
      // топу лендингов не сходилась с итогом проекта.
      landingsUnattributed: { clients: Number(unattributed?.landingsClients ?? 0), revenue: Number(unattributed?.landingsRevenue ?? 0) },
    };
  }

  // Полный (не top-5) список одной категории лидерборда — отдельная страница "сравнить все"
  // (запрос пользователя 2026-08-19: "под каждым топ разделом кнопка на отдельную страницу со
  // списком всех записей для сравнения"). Те же 5 запросов, что и в getLeaderboards выше, но по
  // ОДНОЙ категории за раз (страница открывает ровно одну), без LIMIT 5 — вместо него разумный
  // потолок 200: реальная защита от патологического случая (тысячи уникальных campaignId и т.п.),
  // не осмысленное ограничение "сравнения всех" для обычного проекта.
  async getLeaderboardFull(
    id: string,
    companyId: string,
    category: 'buyers' | 'pixels' | 'landings' | 'campaigns' | 'sources',
    periodQuery: StatsPeriodDto,
    buyerId?: string,
  ) {
    const project = await this.findOne(id, companyId); // проверка владения + 404
    const { since, until } = await resolveStatsPeriod(this.prisma, project.timezone, periodQuery);
    const buyerFilterSql = buyerId ? Prisma.sql`AND c."buyerId" = ${buyerId}` : Prisma.empty;
    // 2000 (было 200): у крупных проектов кампаний за 30 дней уже ровно 200, хвост терялся.
    const FULL_LIST_CAP = 2000;

    if (category === 'buyers') {
      const [buyerRows, users] = await Promise.all([
        this.prisma.$queryRaw<{ buyerId: string; clients: bigint; revenue: string | null }[]>`
          SELECT c."buyerId",
            COUNT(DISTINCT c.id) FILTER (WHERE c."subscribedAt" >= ${since} AND c."subscribedAt" < ${until}) as clients,
            COALESCE(SUM(p.amount) FILTER (WHERE p."createdAt" >= ${since} AND p."createdAt" < ${until}), 0) as revenue
          FROM "Client" c
          LEFT JOIN "Purchase" p ON p."clientId" = c.id AND c."subscribedAt" IS NOT NULL
          WHERE c."projectId" = ${id} AND c."deletedAt" IS NULL AND c."buyerId" IS NOT NULL
          GROUP BY c."buyerId"
          ORDER BY revenue DESC, clients DESC
          LIMIT ${FULL_LIST_CAP}
        `,
        this.prisma.user.findMany({ where: { companyId }, select: { id: true, firstName: true, lastName: true, deletedAt: true } }),
      ]);
      const usersById = new Map(users.map((u) => [u.id, u]));
      return buyerRows.map((r) => {
        const user = usersById.get(r.buyerId);
        return {
          id: r.buyerId,
          // "Удалённый пользователь" — вводящая в заблуждение подпись для этого случая (баг-
          // репорт пользователя 2026-08-20, живой пример): раз usersById строится БЕЗ фильтра
          // deletedAt (см. выше), сюда попадает user===undefined ТОЛЬКО когда buyerId вообще не
          // совпал ни с одним пользователем компании — а это на практике не "баера уволили", а
          // испорченное/усечённое значение (найден и исправлен отдельный баг-репорт того же
          // дня — см. buildTrackedLink в apps/web/src/lib/landings.ts, buyerRef мог обрезаться
          // Facebook при подстановке длинных макросов, т.к. стоял последним параметром ссылки).
          // Настоящий удалённый баер теперь корректно находится (usersById его видит) и красится
          // красным ниже через isDeleted — этот фолбэк остаётся только для действительно битых id.
          name: user ? formatUserName(user) : 'Некорректный ID баера',
          isDeleted: !!user?.deletedAt,
          clients: Number(r.clients),
          revenue: Number(r.revenue || 0),
        };
      });
    }

    if (category === 'pixels') {
      const rows = await this.prisma.$queryRaw<{ pixelId: string; label: string | null; platform: string; clients: bigint; revenue: string | null }[]>`
        SELECT tp.id as "pixelId", tp.label, tp.platform,
          COUNT(DISTINCT c.id) FILTER (WHERE c."subscribedAt" >= ${since} AND c."subscribedAt" < ${until}) as clients,
          COALESCE(SUM(p.amount) FILTER (WHERE p."createdAt" >= ${since} AND p."createdAt" < ${until}), 0) as revenue
        FROM "TrackingPixel" tp
        LEFT JOIN "Client" c ON c."pixelId" = tp.id AND c."deletedAt" IS NULL ${buyerFilterSql}
        LEFT JOIN "Purchase" p ON p."clientId" = c.id AND c."subscribedAt" IS NOT NULL
        WHERE tp."projectId" = ${id}
        GROUP BY tp.id, tp.label, tp.platform
        ORDER BY revenue DESC, clients DESC
        LIMIT ${FULL_LIST_CAP}
      `;
      return rows.map((r) => ({ id: r.pixelId, name: r.label || r.platform, clients: Number(r.clients), revenue: Number(r.revenue || 0) }));
    }

    if (category === 'landings') {
      const rows = await this.prisma.$queryRaw<{ landing_id: string; name: string; subscribers: bigint; revenue: string | null }[]>`
        SELECT l.id as landing_id, l.name,
          COUNT(DISTINCT c.id) FILTER (WHERE c."subscribedAt" >= ${since} AND c."subscribedAt" < ${until}) as subscribers,
          COALESCE(SUM(p.amount) FILTER (WHERE p."createdAt" >= ${since} AND p."createdAt" < ${until}), 0) as revenue
        FROM "Landing" l
        LEFT JOIN "Client" c ON c."landingId" = l.id AND c."deletedAt" IS NULL ${buyerFilterSql}
        LEFT JOIN "Purchase" p ON p."clientId" = c.id AND c."subscribedAt" IS NOT NULL
        WHERE l."projectId" = ${id} AND l."deletedAt" IS NULL
        GROUP BY l.id, l.name
        ORDER BY revenue DESC, subscribers DESC
        LIMIT ${FULL_LIST_CAP}
      `;
      return rows.map((r) => ({ id: r.landing_id, name: r.name, clients: Number(r.subscribers), revenue: Number(r.revenue || 0) }));
    }

    if (category === 'campaigns') {
      const rows = await this.prisma.$queryRaw<{ campaignId: string; campaignName: string | null; clients: bigint; revenue: string | null }[]>`
        SELECT c."campaignId", MAX(c."campaignName") as "campaignName",
          COUNT(DISTINCT c.id) FILTER (WHERE c."subscribedAt" >= ${since} AND c."subscribedAt" < ${until}) as clients,
          COALESCE(SUM(p.amount) FILTER (WHERE p."createdAt" >= ${since} AND p."createdAt" < ${until}), 0) as revenue
        FROM "Client" c
        LEFT JOIN "Purchase" p ON p."clientId" = c.id AND c."subscribedAt" IS NOT NULL
        WHERE c."projectId" = ${id} AND c."deletedAt" IS NULL AND c."campaignId" IS NOT NULL
          ${buyerFilterSql}
        GROUP BY c."campaignId"
        ORDER BY revenue DESC, clients DESC
        LIMIT ${FULL_LIST_CAP}
      `;
      return rows.map((r) => ({ id: r.campaignId, name: r.campaignName || r.campaignId, clients: Number(r.clients), revenue: Number(r.revenue || 0) }));
    }

    // sources — только 2 возможных значения (FACEBOOK/TIKTOK), LIMIT/cap тут чисто формальность.
    const rows = await this.prisma.$queryRaw<{ source: string; clients: bigint; revenue: string | null }[]>`
      SELECT
        ${adSourceSql('c')} as source,
        COUNT(DISTINCT c.id) FILTER (WHERE c."subscribedAt" >= ${since} AND c."subscribedAt" < ${until}) as clients,
        COALESCE(SUM(p.amount) FILTER (WHERE p."createdAt" >= ${since} AND p."createdAt" < ${until}), 0) as revenue
      FROM "Client" c
      LEFT JOIN "Purchase" p ON p."clientId" = c.id AND c."subscribedAt" IS NOT NULL
      WHERE c."projectId" = ${id} AND c."deletedAt" IS NULL
        AND ${hasAdSourceSql('c')}
        ${buyerFilterSql}
      GROUP BY ${adSourceSql('c')}
      ORDER BY revenue DESC, clients DESC
      LIMIT ${FULL_LIST_CAP}
    `;
    // name — сырое 'FACEBOOK'/'TIKTOK', человекочитаемую подпись накладывает фронт (тот же
    // SOURCE_LABEL, что уже используется для топ-5 карточки источников), не дублируем словарь тут.
    return rows.map((r) => ({ id: r.source, name: r.source, clients: Number(r.clients), revenue: Number(r.revenue || 0) }));
  }

  // Развёрнутая воронка (PageView→Lead→Subscribe→Dialogue→Purchase) для конкретных top-5 id
  // одной категории лидерборда (запрос пользователя 2026-07-27: "показывай и просмотры,
  // диалоги, выручка, клики и конверсии из каждой в следующую"). Намеренно ОТДЕЛЬНЫЙ,
  // лениво подгружаемый эндпоинт, а не расширение getLeaderboards — считать это для всех 4
  // категорий на каждой загрузке страницы проекта заметно утяжелило бы её самый частый путь
  // (обычный визит), хотя реально разворачивает эти цифры меньшинство визитов. Фронт зовёт
  // этот метод только когда пользователь реально открыл конкретную вкладку лидерборда (см.
  // projects/[id]/page.tsx, activeLeaderboardTab) — ids уже известны на фронте из уже
  // загруженного getLeaderboards, повторный запрос "какие 5 топовых" не нужен.
  async getLeaderboardFunnel(
    id: string,
    companyId: string,
    category: 'buyers' | 'pixels' | 'landings' | 'campaigns' | 'sources',
    ids: string[],
    periodQuery: StatsPeriodDto,
    buyerId?: string,
  ) {
    const project = await this.findOne(id, companyId); // проверка владения + 404
    const { since, until } = await resolveStatsPeriod(this.prisma, project.timezone, periodQuery);
    if (ids.length === 0) return { items: [] };

    // UNATTRIBUTED_KEY среди ids — строка «Без баера / пикселя / лендинга / кампании / источника»
    // (2026-10-21): её воронка считается теми же правилами, что и у обычных строк, чтобы в
    // интерфейсе остаток выглядел так же, как остальные записи.
    const wantRemainder = ids.includes(UNATTRIBUTED_KEY);
    const realIds = ids.filter((x) => x !== UNATTRIBUTED_KEY);
    const items: LeaderboardFunnelRow[] = [];
    if (realIds.length > 0) {
      if (category === 'landings') items.push(...(await this.getLandingsFunnel(id, realIds, since, until, buyerId)));
      else if (category === 'pixels') items.push(...(await this.getEventColumnFunnel('pixelId', id, realIds, since, until, buyerId)));
      else if (category === 'campaigns') items.push(...(await this.getEventColumnFunnel('campaignId', id, realIds, since, until, buyerId)));
      else if (category === 'sources') items.push(...(await this.getSourcesFunnel(id, realIds, since, until, buyerId)));
      else items.push(...(await this.getBuyersFunnel(id, realIds, since, until)));
    }
    if (wantRemainder) items.push(await this.getUnattributedFunnel(category, id, since, until, category === 'buyers' ? undefined : buyerId));
    return { items };
  }

  // Воронка остатка без атрибуции. Условие «нет значения» — то же, что у строки-остатка в
  // getLeaderboards; просмотры/клики — только там, где у обычных строк этой категории они есть
  // (пиксели, кампании, лендинги), чтобы строка не отличалась составом колонок.
  private async getUnattributedFunnel(
    category: 'buyers' | 'pixels' | 'landings' | 'campaigns' | 'sources',
    projectId: string,
    since: Date,
    until: Date,
    buyerId?: string,
  ): Promise<LeaderboardFunnelRow> {
    const liveLandingSql = (col: Prisma.Sql) =>
      Prisma.sql`EXISTS (SELECT 1 FROM "Landing" lx WHERE lx.id = ${col} AND lx."projectId" = ${projectId} AND lx."deletedAt" IS NULL)`;
    const clientNone: Record<typeof category, Prisma.Sql> = {
      buyers: Prisma.sql`c."buyerId" IS NULL`,
      pixels: Prisma.sql`c."pixelId" IS NULL`,
      campaigns: Prisma.sql`c."campaignId" IS NULL`,
      sources: noAdSourceSql('c'),
      landings: Prisma.sql`(c."landingId" IS NULL OR NOT ${liveLandingSql(Prisma.sql`c."landingId"`)})`,
    };
    const eventNone: Partial<Record<typeof category, Prisma.Sql>> = {
      pixels: Prisma.sql`e."pixelId" IS NULL`,
      campaigns: Prisma.sql`e."campaignId" IS NULL`,
      landings: Prisma.sql`(e.payload->>'landingId' IS NULL OR NOT ${liveLandingSql(Prisma.sql`e.payload->>'landingId'`)})`,
    };
    const clientBuyerSql = buyerId ? Prisma.sql`AND c."buyerId" = ${buyerId}` : Prisma.empty;
    const eventBuyerSql = buyerId ? Prisma.sql`AND e."buyerId" = ${buyerId}` : Prisma.empty;
    const where = clientNone[category];
    const eventWhere = eventNone[category];

    const [[clients], [purchases], events] = await Promise.all([
      this.prisma.$queryRaw<{ subscribes: number; dialogues: number }[]>`
        SELECT
          COUNT(*) FILTER (WHERE c."subscribedAt" >= ${since} AND c."subscribedAt" < ${until})::int as subscribes,
          COUNT(*) FILTER (WHERE c."firstDialogueAt" >= ${since} AND c."firstDialogueAt" < ${until} AND c."subscribedAt" IS NOT NULL AND c."subscribedAt" <= c."firstDialogueAt")::int as dialogues
        FROM "Client" c
        WHERE c."projectId" = ${projectId} AND c."deletedAt" IS NULL AND ${where} ${clientBuyerSql}
      `,
      this.prisma.$queryRaw<{ purchases: number; revenue: string | null }[]>`
        SELECT COUNT(p.id)::int as purchases, COALESCE(SUM(p.amount), 0) as revenue
        FROM "Purchase" p
        JOIN "Client" c ON c.id = p."clientId" AND c."subscribedAt" IS NOT NULL
        WHERE c."projectId" = ${projectId} AND c."deletedAt" IS NULL AND ${where}
          AND p."createdAt" >= ${since} AND p."createdAt" < ${until}
          ${clientBuyerSql}
      `,
      eventWhere
        ? this.prisma.$queryRaw<{ eventName: string; count: number }[]>`
            SELECT e."eventName", COUNT(*)::int as count
            FROM "TrackingEvent" e
            WHERE e."projectId" = ${projectId} AND e."eventName" IN ('PageView', 'Lead')
              AND e."createdAt" >= ${since} AND e."createdAt" < ${until}
              AND ${eventWhere} ${eventBuyerSql}
            GROUP BY e."eventName"
          `
        : Promise.resolve(null),
    ]);

    const row: LeaderboardFunnelRow = {
      id: UNATTRIBUTED_KEY,
      subscribes: clients?.subscribes ?? 0,
      dialogues: clients?.dialogues ?? 0,
      purchases: purchases?.purchases ?? 0,
      revenue: Number(purchases?.revenue ?? 0),
    };
    if (events) {
      row.pageViews = events.find((e) => e.eventName === 'PageView')?.count ?? 0;
      row.leads = events.find((e) => e.eventName === 'Lead')?.count ?? 0;
    }
    return row;
  }

  // PageView/Lead лендинга живут только в TrackingEvent.payload (JSON, см. computeLandingStats
  // в LandingsService — тот же источник, что уже используется на странице статистики самого
  // лендинга). Subscribe/Dialogue надёжнее брать из Client.landingId напрямую: TrackingEvent на
  // Subscribe несёт landingId только для PRIVATE_CHANNEL_REQUEST (см. RecordEventDto.landingId),
  // а Client.landingId проставляется единообразно для всех режимов канала.
  private async getLandingsFunnel(projectId: string, ids: string[], since: Date, until: Date, buyerId?: string) {
    // payload->>'landingId' — PageView/Lead ещё не несли buyerId колонкой (только payload) до
    // 2026-08-03; теперь buyerId — реальная колонка TrackingEvent, фильтруем ей напрямую.
    const eventBuyerSql = buyerId ? Prisma.sql`AND "buyerId" = ${buyerId}` : Prisma.empty;
    const clientBuyerSql = buyerId ? Prisma.sql`AND "buyerId" = ${buyerId}` : Prisma.empty;
    const purchaseBuyerSql = buyerId ? Prisma.sql`AND c."buyerId" = ${buyerId}` : Prisma.empty;
    const [eventRows, clientRows, purchaseRows] = await Promise.all([
      this.prisma.$queryRaw<{ id: string; eventName: string; count: number }[]>`
        SELECT payload->>'landingId' as id, "eventName", COUNT(*)::int as count
        FROM "TrackingEvent"
        WHERE "projectId" = ${projectId} AND "eventName" IN ('PageView', 'Lead')
          AND "createdAt" >= ${since} AND "createdAt" < ${until}
          AND payload->>'landingId' IN (${Prisma.join(ids)})
          ${eventBuyerSql}
        GROUP BY payload->>'landingId', "eventName"
      `,
      this.prisma.$queryRaw<{ id: string; subscribes: number; dialogues: number }[]>`
        SELECT "landingId" as id,
          COUNT(*) FILTER (WHERE "subscribedAt" >= ${since} AND "subscribedAt" < ${until})::int as subscribes,
          COUNT(*) FILTER (WHERE "firstDialogueAt" >= ${since} AND "firstDialogueAt" < ${until} AND "subscribedAt" IS NOT NULL AND "subscribedAt" <= "firstDialogueAt")::int as dialogues
        FROM "Client"
        WHERE "landingId" IN (${Prisma.join(ids)}) AND "deletedAt" IS NULL
          ${clientBuyerSql}
        GROUP BY "landingId"
      `,
      // deletedAt IS NULL добавлен тем же баг-фиксом, что и getBuyersFunnel/getProjectStats ниже
      // (2026-08-05, проект Isabella Ramirez: "выручка 99, топ лендингов суммарно 94") — покупка
      // мягко удалённого (объединённого как дубликат) клиента продолжала считаться в выручке
      // лендинга, хотя строкой выше clientRows уже фильтрует таких клиентов корректно.
      this.prisma.$queryRaw<{ id: string; purchases: number; revenue: string | null }[]>`
        SELECT c."landingId" as id, COUNT(p.id)::int as purchases, COALESCE(SUM(p.amount), 0) as revenue
        FROM "Purchase" p
        JOIN "Client" c ON c.id = p."clientId" AND c."subscribedAt" IS NOT NULL
        WHERE c."landingId" IN (${Prisma.join(ids)}) AND c."deletedAt" IS NULL
          AND p."createdAt" >= ${since} AND p."createdAt" < ${until}
          ${purchaseBuyerSql}
        GROUP BY c."landingId"
      `,
    ]);

    const eventsById = this.groupEventCounts(eventRows);
    const clientsById = new Map(clientRows.map((r) => [r.id, r]));
    const purchasesById = new Map(purchaseRows.map((r) => [r.id, r]));

    return ids.map((id) => ({
      id,
      pageViews: eventsById.get(id)?.PageView ?? 0,
      leads: eventsById.get(id)?.Lead ?? 0,
      subscribes: clientsById.get(id)?.subscribes ?? 0,
      dialogues: clientsById.get(id)?.dialogues ?? 0,
      purchases: purchasesById.get(id)?.purchases ?? 0,
      revenue: Number(purchasesById.get(id)?.revenue ?? 0),
    }));
  }

  // Пиксели и кампании — структурно один и тот же запрос, отличается только колонка. В отличие
  // от лендингов, pixelId/campaignId — реальные колонки TrackingEvent, заполняются
  // (resolveAttribution в TrackingService) для ЛЮБОГО события с известным clientId, включая
  // Subscribe/Dialogue — поэтому здесь вся воронка берётся из TrackingEvent единообразно, без
  // отдельного захода в Client. column — фиксированный union из вызывающего кода (не
  // пользовательский ввод), Prisma.raw безопасен.
  private async getEventColumnFunnel(
    column: 'pixelId' | 'campaignId',
    projectId: string,
    ids: string[],
    since: Date,
    until: Date,
    buyerId?: string,
  ) {
    const col = Prisma.raw(`"${column}"`);
    const eventBuyerSql = buyerId ? Prisma.sql`AND "buyerId" = ${buyerId}` : Prisma.empty;
    const clientBuyerSql = buyerId ? Prisma.sql`AND "buyerId" = ${buyerId}` : Prisma.empty;
    const purchaseBuyerSql = buyerId ? Prisma.sql`AND c."buyerId" = ${buyerId}` : Prisma.empty;
    const [eventRows, clientRows, purchaseRows] = await Promise.all([
      this.prisma.$queryRaw<{ id: string; eventName: string; count: number }[]>`
        SELECT ${col} as id, "eventName", COUNT(*)::int as count
        FROM "TrackingEvent"
        WHERE "projectId" = ${projectId} AND "eventName" IN ('PageView', 'Lead')
          AND "createdAt" >= ${since} AND "createdAt" < ${until}
          AND ${col} IN (${Prisma.join(ids)})
          ${eventBuyerSql}
        GROUP BY ${col}, "eventName"
      `,
      // Subscribe/Dialogue — из Client, не TrackingEvent (тот же приём, что уже правильно
      // использует getLandingsFunnel/getBuyersFunnel) — дедуплицировано по клиенту и совпадает с
      // "источником истины" верхнеуровневого лидерборда (getLeaderboards, тоже считает по
      // Client). Баг-репорт пользователя 2026-08-09 (проект ROLANDO ACUNA): "снизу пикселя в
      // конверсии показывает 77 клиентов а справа показывает 75" — разобрано вживую: у пикселя
      // было 77 строк TrackingEvent(eventName='Subscribe'), из них одна — дубликат события на
      // том же клиенте (2 события на 1 клиента), и ещё у одного клиента событие создалось
      // (createdAt) внутри окна "сегодня", а сам Client.subscribedAt — на 3.5 часа раньше, вне
      // окна (асинхронная запись события отстаёт от момента реальной подписки) — оба эффекта
      // невозможны при подсчёте напрямую по Client.subscribedAt/firstDialogueAt, как здесь.
      this.prisma.$queryRaw<{ id: string; subscribes: number; dialogues: number }[]>`
        SELECT ${col} as id,
          COUNT(*) FILTER (WHERE "subscribedAt" >= ${since} AND "subscribedAt" < ${until})::int as subscribes,
          COUNT(*) FILTER (WHERE "firstDialogueAt" >= ${since} AND "firstDialogueAt" < ${until} AND "subscribedAt" IS NOT NULL AND "subscribedAt" <= "firstDialogueAt")::int as dialogues
        FROM "Client"
        WHERE ${col} IN (${Prisma.join(ids)}) AND "projectId" = ${projectId} AND "deletedAt" IS NULL
          ${clientBuyerSql}
        GROUP BY ${col}
      `,
      // projectId добавлен тем же баг-фиксом, что и getBuyersFunnel выше (2026-08-05) —
      // campaignId — внешний ID рекламной площадки, не гарантированно уникален внутри одной
      // компании между разными проектами (например, одна кампания может вести на несколько
      // разных проектов/каналов) — без явного projectId сумма покупок молча растекалась бы по
      // всем проектам компании с тем же campaignId, тот же класс бага, что уже был у buyers.
      // deletedAt IS NULL добавлен отдельным баг-фиксом того же дня (проект Isabella Ramirez) —
      // покупка мягко удалённого клиента иначе продолжает считаться здесь.
      this.prisma.$queryRaw<{ id: string; purchases: number; revenue: string | null }[]>`
        SELECT c.${col} as id, COUNT(p.id)::int as purchases, COALESCE(SUM(p.amount), 0) as revenue
        FROM "Purchase" p
        JOIN "Client" c ON c.id = p."clientId" AND c."subscribedAt" IS NOT NULL
        WHERE c.${col} IN (${Prisma.join(ids)}) AND c."projectId" = ${projectId} AND c."deletedAt" IS NULL
          AND p."createdAt" >= ${since} AND p."createdAt" < ${until}
          ${purchaseBuyerSql}
        GROUP BY c.${col}
      `,
    ]);

    const eventsById = this.groupEventCounts(eventRows);
    const clientsById = new Map(clientRows.map((r) => [r.id, r]));
    const purchasesById = new Map(purchaseRows.map((r) => [r.id, r]));

    return ids.map((id) => ({
      id,
      pageViews: eventsById.get(id)?.PageView ?? 0,
      leads: eventsById.get(id)?.Lead ?? 0,
      subscribes: clientsById.get(id)?.subscribes ?? 0,
      dialogues: clientsById.get(id)?.dialogues ?? 0,
      purchases: purchasesById.get(id)?.purchases ?? 0,
      revenue: Number(purchasesById.get(id)?.revenue ?? 0),
    }));
  }

  // Без PageView/Lead — эта воронка ("топ баеров" ПРОТИВ друг друга) осталась как была, только
  // Subscribe/Dialogue/Purchase (Client.buyerId). Уточнение 2026-08-03: TrackingEvent.buyerId
  // теперь реальная колонка (см. TrackingService.resolveAttribution) — просмотры/клики баеру
  // технически ужЕ приписываются (см. getLandingsFunnel/getEventColumnFunnel/getAdBreakdown
  // выше), это НЕ архитектурное ограничение. Здесь просто не добавлено намеренно — категория
  // "buyers" ранжирует баеров друг против друга, добавление pageViews/leads сюда — отдельная
  // задача, не запрошенная в рамках "только свои клиенты".
  // Баг-репорт пользователя 2026-08-05 (расхождение выручки на странице проекта — разворот
  // строки баера в "Топ баеров" показывал $701/11 покупок, реальная цифра по ЭТОМУ проекту —
  // $129/1 покупка) — обе SQL ниже фильтровали только по buyerId, без projectId вообще: баер
  // мог работать на несколько проектов компании, и обе агрегации молча суммировали ВСЕ его
  // клиенты/покупки по компании целиком, а не только по проекту, со страницы которого сделан
  // запрос. Тот же класс бага, что уже чинили для buyers/pixels в getLeaderboards выше
  // (INNER-JOIN прятал нулевые строки) — здесь другой механизм (отсутствующий фильтр), тот же
  // симптом "не то число там, где ждёшь".
  private async getBuyersFunnel(projectId: string, ids: string[], since: Date, until: Date) {
    const [clientRows, purchaseRows] = await Promise.all([
      this.prisma.$queryRaw<{ id: string; subscribes: number; dialogues: number }[]>`
        SELECT "buyerId" as id,
          COUNT(*) FILTER (WHERE "subscribedAt" >= ${since} AND "subscribedAt" < ${until})::int as subscribes,
          COUNT(*) FILTER (WHERE "firstDialogueAt" >= ${since} AND "firstDialogueAt" < ${until} AND "subscribedAt" IS NOT NULL AND "subscribedAt" <= "firstDialogueAt")::int as dialogues
        FROM "Client"
        WHERE "buyerId" IN (${Prisma.join(ids)}) AND "projectId" = ${projectId} AND "deletedAt" IS NULL
        GROUP BY "buyerId"
      `,
      // deletedAt IS NULL добавлен отдельным баг-фиксом того же дня (2026-08-05, проект Isabella
      // Ramirez: "выручка 99, а в топ баеров сумма 94") — clientRows выше уже фильтрует мягко
      // удалённых клиентов корректно, а эта, вторая, покупка-агрегация — нет, из-за чего покупка
      // объединённого-как-дубликат клиента продолжала считаться в развороте баера.
      this.prisma.$queryRaw<{ id: string; purchases: number; revenue: string | null }[]>`
        SELECT c."buyerId" as id, COUNT(p.id)::int as purchases, COALESCE(SUM(p.amount), 0) as revenue
        FROM "Purchase" p
        JOIN "Client" c ON c.id = p."clientId" AND c."subscribedAt" IS NOT NULL
        WHERE c."buyerId" IN (${Prisma.join(ids)}) AND c."projectId" = ${projectId} AND c."deletedAt" IS NULL
          AND p."createdAt" >= ${since} AND p."createdAt" < ${until}
        GROUP BY c."buyerId"
      `,
    ]);

    const clientsById = new Map(clientRows.map((r) => [r.id, r]));
    const purchasesById = new Map(purchaseRows.map((r) => [r.id, r]));

    return ids.map((id) => ({
      id,
      subscribes: clientsById.get(id)?.subscribes ?? 0,
      dialogues: clientsById.get(id)?.dialogues ?? 0,
      purchases: purchasesById.get(id)?.purchases ?? 0,
      revenue: Number(purchasesById.get(id)?.revenue ?? 0),
    }));
  }

  // Разворот "Топ источников" (запрос пользователя 2026-08-18) — та же форма ответа, что и
  // getBuyersFunnel выше (subscribes/dialogues/purchases/revenue, без pageViews/leads — у
  // TrackingEvent нет колонки fbclid/ttclid, только у Client, поэтому просмотры/клики сюда не
  // подтянуть тем же приёмом, что getEventColumnFunnel делает для pixelId/campaignId). ids —
  // буквально 'FACEBOOK'/'TIKTOK' (не настоящие id из БД), поэтому WHERE — явные предикаты по
  // fbclid/ttclid, а не IN (ids) по колонке.
  private async getSourcesFunnel(projectId: string, ids: string[], since: Date, until: Date, buyerId?: string) {
    const wanted = ids.filter((id): id is AdSource => (AD_SOURCES as readonly string[]).includes(id));
    if (!wanted.length) return ids.map((id) => ({ id, subscribes: 0, dialogues: 0, purchases: 0, revenue: 0 }));
    const clientBuyerSql = buyerId ? Prisma.sql`AND "buyerId" = ${buyerId}` : Prisma.empty;
    const purchaseBuyerSql = buyerId ? Prisma.sql`AND c."buyerId" = ${buyerId}` : Prisma.empty;

    const [clientRows, purchaseRows] = await Promise.all([
      this.prisma.$queryRaw<{ source: string; subscribes: number; dialogues: number }[]>`
        SELECT
          ${adSourceSql()} as source,
          COUNT(*) FILTER (WHERE "subscribedAt" >= ${since} AND "subscribedAt" < ${until})::int as subscribes,
          COUNT(*) FILTER (WHERE "firstDialogueAt" >= ${since} AND "firstDialogueAt" < ${until} AND "subscribedAt" IS NOT NULL AND "subscribedAt" <= "firstDialogueAt")::int as dialogues
        FROM "Client"
        WHERE "projectId" = ${projectId} AND "deletedAt" IS NULL
          AND ${adSourceSql()} IN (${Prisma.join(wanted)})
          ${clientBuyerSql}
        GROUP BY ${adSourceSql()}
      `,
      this.prisma.$queryRaw<{ source: string; purchases: number; revenue: string | null }[]>`
        SELECT
          ${adSourceSql('c')} as source,
          COUNT(p.id)::int as purchases, COALESCE(SUM(p.amount), 0) as revenue
        FROM "Purchase" p
        JOIN "Client" c ON c.id = p."clientId" AND c."subscribedAt" IS NOT NULL
        WHERE c."projectId" = ${projectId} AND c."deletedAt" IS NULL
          AND ${adSourceSql('c')} IN (${Prisma.join(wanted)})
          AND p."createdAt" >= ${since} AND p."createdAt" < ${until}
          ${purchaseBuyerSql}
        GROUP BY ${adSourceSql('c')}
      `,
    ]);

    const clientsById = new Map(clientRows.map((r) => [r.source, r]));
    const purchasesById = new Map(purchaseRows.map((r) => [r.source, r]));

    return ids.map((id) => ({
      id,
      subscribes: clientsById.get(id)?.subscribes ?? 0,
      dialogues: clientsById.get(id)?.dialogues ?? 0,
      purchases: purchasesById.get(id)?.purchases ?? 0,
      revenue: Number(purchasesById.get(id)?.revenue ?? 0),
    }));
  }

  private groupEventCounts(rows: { id: string; eventName: string; count: number }[]): Map<string, Record<string, number>> {
    const byId = new Map<string, Record<string, number>>();
    for (const r of rows) {
      const m = byId.get(r.id) ?? {};
      m[r.eventName] = r.count;
      byId.set(r.id, m);
    }
    return byId;
  }

  // Логи доставки в пиксели (запрос пользователя 2026-07-04) — "что отправлялось платформе
  // трафика и статус". TrackingEventDelivery уже существовал (создавался в TrackingProcessor
  // для КАЖДОЙ пары событие+пиксель), просто нигде не показывался в UI до сих пор.
  // requestPayload/responsePayload (запрос пользователя 2026-07-28: "сделай как у конкурентов,
  // полностью с отчётом") — реальное тело запроса к Facebook/TikTok и реальный ответ платформы,
  // персистятся на TrackingEventDelivery с 2026-07-28. access_token пикселя в НИХ никогда не
  // попадает (FB: отдельное поле body, не входит в eventData; TikTok: HTTP-заголовок, не body) —
  // но для includeCurlCommand (см. ниже) он подставляется на лету, читается из TrackingPixel
  // напрямую, никогда не персистится вместе с логами.
  //
  // PageView/Lead исключены из выдачи безусловно (запрос пользователя 2026-07-29, "убери со
  // страницы логов пикселей pageview и lead, чтобы визуально не мешали") — это самые частые
  // события (на каждый заход на лендинг), они забивают список и прячут реально важные
  // Subscribe/Unsubscribe/Dialogue/Purchase. Не просто фильтр по умолчанию — исключение всегда
  // активно, независимо от filters.eventName.
  async getPixelLogs(
    id: string,
    companyId: string,
    filters: { page?: number; limit?: number; pixelId?: string; status?: string; eventName?: string },
    includeCurlCommand = false,
    // Баер с видимостью «только свои пиксели» (2026-10-24) — только отправки его пикселей.
    pixelOwnerId?: string,
  ) {
    await this.findOne(id, companyId); // проверка владения + 404

    const page = filters.page || 1;
    const limit = Math.min(filters.limit || 50, 200);

    // Скорость (жалоба 2026-10-25: «долго грузились» — у крупного проекта 19 с на страницу + 7 с на
    // подсчёт). Prisma-фильтр через связь сортировал все 2,6 млн отправок по sentAt с диска, а события
    // проекта проверял потом. Здесь наоборот: сначала события проекта по индексу (projectId,
    // eventName) — «не PageView/Lead/TelegramRedirect» записано диапазонами, иначе индекс не
    // работает (у этих событий отправок в пиксели не бывает вообще), — затем их отправки по индексу
    // eventId. Результат сверен со старым запросом один в один.
    const eventSql = filters.eventName
      ? Prisma.sql`"eventName" = ${filters.eventName}`
      : Prisma.sql`("eventName" < 'Lead' OR ("eventName" > 'Lead' AND "eventName" < 'PageView') OR ("eventName" > 'PageView' AND "eventName" < 'TelegramRedirect') OR "eventName" > 'TelegramRedirect')`;
    const deliverySql = Prisma.sql`
      ${filters.pixelId ? Prisma.sql`AND d."pixelId" = ${filters.pixelId}` : Prisma.empty}
      ${filters.status ? Prisma.sql`AND d.status = ${filters.status}` : Prisma.empty}
      ${pixelOwnerId ? Prisma.sql`AND d."pixelId" IN (SELECT tp.id FROM "TrackingPixel" tp WHERE tp."createdById" = ${pixelOwnerId})` : Prisma.empty}`;
    const fromSql = Prisma.sql`
      FROM (SELECT e.id FROM "TrackingEvent" e WHERE e."projectId" = ${id} AND ${eventSql}) ev
      CROSS JOIN LATERAL (SELECT d.id, d."sentAt" FROM "TrackingEventDelivery" d WHERE d."eventId" = ev.id ${deliverySql}) d`;

    const [pageIds, countRows] = await Promise.all([
      this.prisma.$queryRaw<{ id: string }[]>`SELECT d.id ${fromSql} ORDER BY d."sentAt" DESC, d.id DESC LIMIT ${limit} OFFSET ${(page - 1) * limit}`,
      this.prisma.$queryRaw<{ n: number }[]>`SELECT COUNT(*)::int AS n ${fromSql}`,
    ]);
    const total = countRows[0]?.n ?? 0;
    const order = new Map(pageIds.map((r, i) => [r.id, i]));

    const [rows] = await Promise.all([
      this.prisma.trackingEventDelivery.findMany({
        where: { id: { in: pageIds.map((r) => r.id) } },
        select: {
          id: true,
          status: true,
          error: true,
          externalEventId: true,
          sentAt: true,
          requestPayload: true,
          responsePayload: true,
          httpStatus: true,
          pixel: {
            select: {
              id: true,
              platform: true,
              label: true,
              pixelId: true,
              ...(includeCurlCommand ? { accessToken: true, testEventCode: true } : {}),
            },
          },
          event: {
            select: {
              eventName: true,
              eventTime: true,
              payload: true,
              adId: true,
              adName: true,
              campaignId: true,
              campaignName: true,
            },
          },
        },
      }),
    ]);
    const items = rows.sort((a, b) => (order.get(a.id) ?? 0) - (order.get(b.id) ?? 0));

    // curlCommand — готовая команда с настоящим access_token, чтобы можно было вставить прямо в
    // терминал (запрос пользователя 2026-07-29, доступ только у OWNER — includeCurlCommand
    // приходит из контроллера уже проверенным по роли). Строится на лету из уже сохранённого
    // requestPayload — если его нет (запись до 2026-07-28, требование логов ещё не было), curl
    // не собрать, поле просто не добавляется.
    const itemsWithCurl = includeCurlCommand
      ? items.map((item) => {
          const pixel = item.pixel as typeof item.pixel & { accessToken?: string; testEventCode?: string | null };
          if (!item.requestPayload || !pixel.accessToken) return item;
          const curlCommand = buildPixelCurlCommand(pixel.platform, pixel.pixelId, pixel.accessToken, item.requestPayload, pixel.testEventCode);
          const { accessToken: _accessToken, testEventCode: _testEventCode, ...pixelWithoutToken } = pixel;
          return { ...item, pixel: pixelWithoutToken, curlCommand };
        })
      : items;

    return { items: itemsWithCurl, total, page, limit, totalPages: Math.ceil(total / limit) };
  }

  // Управление операторами проекта (запрос пользователя 2026-07-31) — доступ Operator к
  // проекту больше не назначается один раз при создании участника, а выдаётся/снимается
  // отдельно, здесь. Живёт в ProjectsService, а не в TeamService, т.к. точка входа — карточка
  // проекта, не /team; переиспользует те же team-role.util хелперы, что и /team.
  // Публичный с 2026-10-24 — им же проверяется назначение операторов на чаты (ChatAccessService).
  async assertCanManageProjectOperators(projectId: string, companyId: string, requesterId: string, requesterRole: UserRole): Promise<void> {
    await this.findOne(projectId, companyId); // 404, если проект не в этой компании
    assertCanAccessTeamManagement(requesterRole);
    await assertOperatorAdminScope(this.prisma, requesterId, requesterRole, UserRole.OPERATOR, [projectId]);
  }

  async listProjectOperators(projectId: string, companyId: string, requesterId: string, requesterRole: UserRole) {
    await this.assertCanManageProjectOperators(projectId, companyId, requesterId, requesterRole);
    return this.prisma.user.findMany({
      where: { companyId, deletedAt: null, role: UserRole.OPERATOR, projectAccess: { some: { projectId } } },
      select: { id: true, firstName: true, lastName: true, email: true, isActive: true },
      orderBy: { createdAt: 'asc' },
    });
  }

  // Company-wide, НЕ сужено до пересечения с проектами Оператор-админа (подтверждено
  // AskUserQuestion 2026-07-31: иначе только что созданного оператора с 0 проектов ему было
  // бы неоткуда взять) — только имя/email, без деталей доступа к другим проектам.
  async listOperatorCandidates(projectId: string, companyId: string, requesterId: string, requesterRole: UserRole) {
    await this.assertCanManageProjectOperators(projectId, companyId, requesterId, requesterRole);
    return this.prisma.user.findMany({
      where: { companyId, deletedAt: null, role: UserRole.OPERATOR, projectAccess: { none: { projectId } } },
      select: { id: true, firstName: true, lastName: true, email: true },
      orderBy: { firstName: 'asc' },
    });
  }

  async addOperatorToProject(projectId: string, companyId: string, requesterId: string, requesterRole: UserRole, userId: string): Promise<void> {
    await this.assertCanManageProjectOperators(projectId, companyId, requesterId, requesterRole);
    const target = await this.prisma.user.findFirst({ where: { id: userId, companyId, deletedAt: null, role: UserRole.OPERATOR } });
    if (!target) throw new BadRequestException('Пользователь не найден или не является оператором');

    await this.prisma.projectAccess.upsert({
      where: { userId_projectId: { userId, projectId } },
      create: { userId, projectId },
      update: {},
    });
    // Фиксированный дефолтный набор роли, без ручной настройки (запрос пользователя
    // 2026-07-31: "убираем у операторов разрешения как они до этого давались") — не
    // перезаписывает уже существующие права, если оператора когда-то уже добавляли сюда.
    await this.permissionsService.seedDefaultsIfEmpty(userId, projectId, UserRole.OPERATOR);
  }

  async removeOperatorFromProject(projectId: string, companyId: string, requesterId: string, requesterRole: UserRole, userId: string): Promise<void> {
    await this.assertCanManageProjectOperators(projectId, companyId, requesterId, requesterRole);
    const target = await this.prisma.user.findFirst({ where: { id: userId, companyId, deletedAt: null, role: UserRole.OPERATOR } });
    if (!target) throw new BadRequestException('Пользователь не найден или не является оператором');

    // Та же дисциплина очистки, что и в TeamService.update — не оставлять осиротевшие
    // UserPermission-строки, иначе повторное добавление того же оператора на этот же проект
    // тихо воскресит старый набор прав в обход seedDefaultsIfEmpty.
    await this.prisma.$transaction([
      this.prisma.projectAccess.deleteMany({ where: { userId, projectId } }),
      this.prisma.userPermission.deleteMany({ where: { userId, projectId } }),
      // И назначения на чаты проекта (2026-10-24) — по той же причине: иначе повторное добавление
      // молча вернуло бы прежний доступ к чатам.
      this.prisma.chatResourceAccess.deleteMany({ where: { userId, projectId } }),
    ]);
  }

  // Журнал реквизитов (запрос пользователя 2026-08-27) — PaymentDetailsLog не в
  // modelsWithCompany (ручное projectId-скоупирование, тот же принцип, что у Push/
  // PersonalBroadcast), поэтому явно проверяем принадлежность проекта компании через
  // findOne (throws NotFoundException при чужом id) прежде, чем читать записи.
  // Сводка для страницы-пикера (запрос пользователя 2026-08-29) — сколько записей за СЕГОДНЯ
  // (календарные сутки в часовом поясе КАЖДОГО проекта — тот же resolveStatsPeriod, что и везде
  // в проекте) и когда была последняя запись вообще (без ограничения периодом). Проектов с
  // подключённым личным аккаунтом обычно немного (сейчас 5), поэтому цикл с отдельным запросом
  // на проект — не проблема производительности, а не одна raw-агрегация на все сразу.
  async getPaymentDetailsLogSummary(companyId: string, requesterRole: UserRole) {
    if (requesterRole !== UserRole.OWNER) throw new ForbiddenException('Журнал реквизитов доступен только владельцу компании');

    const projects = await this.prisma.project.findMany({
      where: { companyId, deletedAt: null, channel: { tgSessionEncrypted: { not: null } } },
      select: { id: true, timezone: true },
    });

    const summaries = await Promise.all(
      projects.map(async (p) => {
        const { since, until } = await resolveStatsPeriod(this.prisma, p.timezone, { period: 'today' });
        const [todayCount, last] = await Promise.all([
          this.prisma.paymentDetailsLog.count({ where: { projectId: p.id, sentAt: { gte: since, lt: until } } }),
          this.prisma.paymentDetailsLog.findFirst({ where: { projectId: p.id }, orderBy: { sentAt: 'desc' }, select: { sentAt: true } }),
        ]);
        return { projectId: p.id, todayCount, lastSentAt: last?.sentAt ?? null };
      }),
    );

    return summaries;
  }

  async getPaymentDetailsLog(projectId: string, companyId: string, requesterRole: UserRole, filters: PaymentDetailsLogFiltersDto) {
    // Явная проверка, не @Roles() — OWNER/ADMIN на одном ранге в RolesGuard, декоратор не может
    // выразить "только Owner" (см. комментарий в ProjectsController).
    if (requesterRole !== UserRole.OWNER) throw new ForbiddenException('Журнал реквизитов доступен только владельцу компании');

    const project = await this.findOne(projectId, companyId);

    const page = filters.page ?? 1;
    const take = Math.min(Math.max(filters.pageSize ?? 25, 1), 100);
    const skip = Math.max(page - 1, 0) * take;

    // Период (запрос пользователя 2026-08-29: "добавь периоды как на главной странице проекта") —
    // тот же resolveStatsPeriod, что и весь остальной проект, календарно выровненный по часовому
    // поясу проекта. Без period в запросе — вся история (журнал по умолчанию НЕ обрезан 30
    // днями, в отличие от стат.виджетов проекта: пропустить реквизиты, отправленные раньше,
    // было бы хуже, чем показать лишнее).
    const { since, until } = filters.period ? await resolveStatsPeriod(this.prisma, project.timezone, filters) : { since: undefined, until: undefined };

    const where: Prisma.PaymentDetailsLogWhereInput = {
      projectId,
      ...(since && until ? { sentAt: { gte: since, lt: until } } : {}),
      ...(filters.search ? { messageText: { contains: filters.search, mode: 'insensitive' as const } } : {}),
    };

    const [items, total] = await Promise.all([
      this.prisma.paymentDetailsLog.findMany({
        where,
        orderBy: { sentAt: 'desc' },
        skip,
        take,
        include: { client: { select: { id: true, tgFirstName: true, tgLastName: true, tgUsername: true } } },
      }),
      this.prisma.paymentDetailsLog.count({ where }),
    ]);

    return { items, total, page, pageSize: take };
  }
}
