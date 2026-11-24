import { ForbiddenException, Injectable, Logger } from '@nestjs/common';
import { Prisma, UserRole } from '@prisma/client';
import { PrismaService } from '../../prisma/prisma.service';
import { isElevatedRole } from '../../common/permissions/permission.constants';

// Журнал действий сотрудников (запрос пользователя 2026-11-24). Пишет ActivityLogInterceptor, читает
// страница «Журнал действий» в Studio (владелец/админы). Подробности — в комментарии к модели
// UserActionLog в schema.prisma.

export interface ActivityTarget {
  type: string;
  id: string;
  label: string | null;
  projectId?: string | null;
}

export interface ActivityRecord {
  companyId: string;
  userId: string | null;
  impersonatorId: string | null;
  method: string;
  route: string;
  section: string;
  path: string;
  params: unknown;
  query: unknown;
  body: unknown;
  targets: ActivityTarget[];
  statusCode: number;
  errorMessage: string | null;
  durationMs: number;
  ip: string | null;
  userAgent: string | null;
}

export interface ActivityListQuery {
  page?: number;
  limit?: number;
  userId?: string;
  projectId?: string;
  section?: string;
  status?: 'ok' | 'error';
  from?: string;
  to?: string;
  search?: string;
}

// Параметр маршрута -> тип объекта. `:id` определяется по сегменту перед ним (/domains/:id).
const PARAM_TYPES: Record<string, string> = {
  projectId: 'project',
  landingId: 'landing',
  domainId: 'domain',
  pathId: 'domainPath',
  userId: 'user',
  clientId: 'client',
  channelId: 'channel',
  botId: 'projectBot',
  linkId: 'botLink',
  flowId: 'automationFlow',
  ruleId: 'cloakingRule',
  groupId: 'abTestGroup',
  fieldId: 'chatField',
  tagId: 'chatTag',
  stageId: 'chatStage',
};

const SEGMENT_TYPES: Record<string, string> = {
  projects: 'project',
  landings: 'landing',
  domains: 'domain',
  paths: 'domainPath',
  team: 'user',
  clients: 'client',
  channels: 'channel',
  pushes: 'push',
  recurring: 'pushRecurrence',
  pixels: 'pixel',
  scenarios: 'botScenario',
  conversations: 'conversation',
  messages: 'chatMessage',
  'personal-broadcasts': 'personalBroadcast',
  stories: 'story',
  templates: 'chatTemplate',
  operators: 'user',
  bots: 'projectBot',
  'bot-links': 'botLink',
  automations: 'automationFlow',
  rules: 'cloakingRule',
  'ab-test-groups': 'abTestGroup',
};

// Ключи тела запроса, которые ссылаются на объекты (например, POST /domains/:id/paths { landingId }).
const BODY_TYPES: Record<string, string> = {
  projectId: 'project',
  projectIds: 'project',
  landingId: 'landing',
  domainId: 'domain',
  userId: 'user',
  userIds: 'user',
  assigneeUserId: 'user',
  targetUserId: 'user',
  clientId: 'client',
  abTestGroupId: 'abTestGroup',
};

const MAX_TARGETS = 20;
const RESOLVE_TIMEOUT_MS = 1500;
const CUID = /^c[a-z0-9]{20,32}$/;

type Resolved = { label: string | null; projectId?: string | null } | null;

function personName(first?: string | null, last?: string | null, username?: string | null): string | null {
  const name = [first, last].filter(Boolean).join(' ').trim();
  if (name && username) return `${name} (@${username})`;
  return name || (username ? `@${username}` : null);
}

@Injectable()
export class ActivityLogService {
  private readonly logger = new Logger(ActivityLogService.name);

  constructor(private prisma: PrismaService) {}

  // Названия объектов запроса — снимаются ДО выполнения (иначе после удаления их не узнать).
  // Best-effort: любая ошибка/таймаут даёт объект без названия, запрос пользователя не задерживается
  // дольше RESOLVE_TIMEOUT_MS. Все выборки ограничены companyId — чужой id не даёт чужого названия.
  async resolveTargets(companyId: string, route: string, params: Record<string, string>, body: unknown): Promise<ActivityTarget[]> {
    const wanted: Array<{ type: string; id: string }> = [];
    const add = (type: string | undefined, id: unknown) => {
      if (!type || typeof id !== 'string' || !id || wanted.length >= MAX_TARGETS) return;
      if (!wanted.some((w) => w.type === type && w.id === id)) wanted.push({ type, id });
    };

    const segments = route.split('/').filter(Boolean);
    segments.forEach((seg, i) => {
      if (!seg.startsWith(':')) return;
      const name = seg.slice(1);
      const value = params[name];
      if (name === 'id' || name === 'key' || name === 'token' || name === 'elementId' || name === 'stepId') {
        if (name === 'id') add(SEGMENT_TYPES[segments[i - 1]], value);
        return;
      }
      add(PARAM_TYPES[name], value);
    });

    if (body && typeof body === 'object' && !Array.isArray(body)) {
      for (const [key, type] of Object.entries(BODY_TYPES)) {
        const v = (body as Record<string, unknown>)[key];
        if (Array.isArray(v)) v.slice(0, 10).forEach((id) => add(type, id));
        else add(type, v);
      }
    }

    if (wanted.length === 0) return [];

    const work = Promise.all(
      wanted.map(async (w) => {
        let resolved: Resolved = null;
        try {
          resolved = CUID.test(w.id) || w.type === 'pushRecurrence' ? await this.resolveOne(companyId, w.type, w.id) : null;
        } catch {
          resolved = null;
        }
        return { type: w.type, id: w.id, label: resolved?.label ?? null, projectId: resolved?.projectId ?? null };
      }),
    );
    const fallback = new Promise<ActivityTarget[]>((resolve) =>
      setTimeout(() => resolve(wanted.map((w) => ({ ...w, label: null, projectId: null }))), RESOLVE_TIMEOUT_MS),
    );
    return Promise.race([work, fallback]);
  }

  // Созданный объект (POST) виден только в ответе — берём оттуда id и название, чтобы в журнале
  // было «создал лендинг «X»», а не голый маршрут.
  targetFromResponse(route: string, section: string, response: unknown): ActivityTarget | null {
    if (!response || typeof response !== 'object' || Array.isArray(response)) return null;
    const r = response as Record<string, unknown>;
    if (typeof r.id !== 'string' || !CUID.test(r.id)) return null;
    const segments = route.split('/').filter((s) => s && !s.startsWith(':'));
    const type = SEGMENT_TYPES[segments[segments.length - 1]] ?? SEGMENT_TYPES[section];
    if (!type) return null;
    const labelKey = ['name', 'title', 'domain', 'path', 'label', 'command', 'email'].find((k) => typeof r[k] === 'string' && r[k]);
    return {
      type,
      id: r.id,
      label: labelKey ? String(r[labelKey]).slice(0, 200) : null,
      projectId: typeof r.projectId === 'string' ? r.projectId : type === 'project' ? r.id : null,
    };
  }

  private async resolveOne(companyId: string, type: string, id: string): Promise<Resolved> {
    const p = this.prisma;
    switch (type) {
      case 'project': {
        const r = await p.project.findFirst({ where: { id, companyId }, select: { name: true } });
        return r && { label: r.name, projectId: id };
      }
      case 'landing': {
        const r = await p.landing.findFirst({ where: { id, companyId }, select: { name: true, projectId: true } });
        return r && { label: r.name, projectId: r.projectId };
      }
      case 'domain': {
        const r = await p.domain.findFirst({ where: { id, companyId }, select: { domain: true, projectId: true } });
        return r && { label: r.domain, projectId: r.projectId };
      }
      case 'domainPath': {
        const r = await p.domainPath.findFirst({
          where: { id, domain: { companyId } },
          select: { path: true, domain: { select: { domain: true } }, landing: { select: { name: true, projectId: true } } },
        });
        if (!r) return null;
        const where = `${r.domain.domain}${r.path}`;
        return { label: r.landing ? `${where} → «${r.landing.name}»` : where, projectId: r.landing?.projectId ?? null };
      }
      case 'user': {
        const r = await p.user.findFirst({ where: { id, companyId }, select: { firstName: true, lastName: true, email: true } });
        return r && { label: `${[r.firstName, r.lastName].filter(Boolean).join(' ')} (${r.email})` };
      }
      case 'client': {
        const r = await p.client.findFirst({
          where: { id, companyId },
          select: { tgFirstName: true, tgLastName: true, tgUsername: true, email: true, projectId: true },
        });
        return r && { label: personName(r.tgFirstName, r.tgLastName, r.tgUsername) ?? r.email ?? null, projectId: r.projectId };
      }
      case 'channel': {
        const r = await p.channel.findFirst({ where: { id, project: { companyId } }, select: { name: true, tgBotUsername: true, projectId: true } });
        return r && { label: r.tgBotUsername ? `${r.name} (@${r.tgBotUsername})` : r.name, projectId: r.projectId };
      }
      case 'push': {
        const r = await p.push.findFirst({ where: { id, project: { companyId } }, select: { name: true, projectId: true } });
        return r && { label: r.name, projectId: r.projectId };
      }
      case 'pushRecurrence': {
        const r = await p.pushRecurrence.findFirst({ where: { id, companyId }, select: { name: true } });
        return r && { label: r.name };
      }
      case 'pixel': {
        const r = await p.trackingPixel.findFirst({
          where: { id, project: { companyId } },
          select: { label: true, pixelId: true, platform: true, projectId: true },
        });
        return r && { label: `${r.platform} ${r.label ? `${r.label} (${r.pixelId})` : r.pixelId}`, projectId: r.projectId };
      }
      case 'botScenario': {
        const r = await p.botScenario.findFirst({ where: { id, companyId }, select: { command: true } });
        return r && { label: r.command };
      }
      case 'conversation': {
        const r = await p.conversation.findFirst({
          where: { id, companyId },
          select: { peerFirstName: true, peerLastName: true, peerUsername: true, projectId: true },
        });
        return r && { label: personName(r.peerFirstName, r.peerLastName, r.peerUsername), projectId: r.projectId };
      }
      case 'chatMessage': {
        const r = await p.chatMessage.findFirst({
          where: { id, conversation: { companyId } },
          select: { text: true, conversation: { select: { projectId: true } } },
        });
        if (!r) return null;
        const text = r.text ? (r.text.length > 80 ? `${r.text.slice(0, 80)}…` : r.text) : '(медиа)';
        return { label: text, projectId: r.conversation.projectId };
      }
      case 'personalBroadcast': {
        const r = await p.personalBroadcast.findFirst({ where: { id, project: { companyId } }, select: { name: true, projectId: true } });
        return r && { label: r.name, projectId: r.projectId };
      }
      case 'projectBot': {
        const r = await p.projectBot.findFirst({ where: { id, companyId }, select: { tgBotUsername: true, projectId: true } });
        return r && { label: r.tgBotUsername ? `@${r.tgBotUsername}` : null, projectId: r.projectId };
      }
      case 'botLink': {
        const r = await p.botLink.findFirst({ where: { id, companyId }, select: { name: true, projectId: true } });
        return r && { label: r.name, projectId: r.projectId };
      }
      case 'automationFlow': {
        const r = await p.automationFlow.findFirst({ where: { id, companyId }, select: { name: true, projectId: true } });
        return r && { label: r.name, projectId: r.projectId };
      }
      case 'cloakingRule': {
        const r = await p.cloakingRule.findFirst({
          where: { id, landing: { companyId } },
          select: { name: true, landing: { select: { name: true, projectId: true } } },
        });
        return r && { label: `${r.name ?? 'правило'} («${r.landing.name}»)`, projectId: r.landing.projectId };
      }
      case 'abTestGroup': {
        const r = await p.abTestGroup.findFirst({ where: { id, companyId }, select: { name: true, projectId: true } });
        return r && { label: r.name ?? 'A/B-тест', projectId: r.projectId };
      }
      case 'chatTemplate': {
        const r = await p.chatTemplate.findFirst({ where: { id, companyId }, select: { title: true, code: true } });
        return r && { label: `${r.title} (#${r.code})` };
      }
      case 'chatTag': {
        const r = await p.chatTag.findFirst({ where: { id, companyId }, select: { name: true, projectId: true } });
        return r && { label: r.name, projectId: r.projectId };
      }
      case 'chatStage': {
        const r = await p.chatStage.findFirst({ where: { id, companyId }, select: { name: true, projectId: true } });
        return r && { label: r.name, projectId: r.projectId };
      }
      case 'chatField': {
        const r = await p.chatCustomField.findFirst({ where: { id, companyId }, select: { name: true, projectId: true } });
        return r && { label: r.name, projectId: r.projectId };
      }
      default:
        return null;
    }
  }

  async record(rec: ActivityRecord): Promise<void> {
    const projectId = rec.targets.find((t) => t.projectId)?.projectId ?? null;
    const searchText = [
      rec.method,
      rec.path,
      rec.route,
      ...rec.targets.flatMap((t) => [t.id, t.label ?? '']),
      rec.body ? JSON.stringify(rec.body).slice(0, 3000) : '',
      rec.errorMessage ?? '',
    ]
      .join(' ')
      .toLowerCase();

    await this.prisma.userActionLog.create({
      data: {
        companyId: rec.companyId,
        userId: rec.userId,
        impersonatorId: rec.impersonatorId,
        method: rec.method,
        route: rec.route,
        section: rec.section,
        path: rec.path.slice(0, 2000),
        params: (rec.params ?? Prisma.JsonNull) as Prisma.InputJsonValue,
        query: (rec.query ?? Prisma.JsonNull) as Prisma.InputJsonValue,
        body: (rec.body ?? Prisma.JsonNull) as Prisma.InputJsonValue,
        targets: (rec.targets.length ? rec.targets : Prisma.JsonNull) as unknown as Prisma.InputJsonValue,
        projectId,
        statusCode: rec.statusCode,
        errorMessage: rec.errorMessage?.slice(0, 2000) ?? null,
        durationMs: rec.durationMs,
        ip: rec.ip,
        userAgent: rec.userAgent?.slice(0, 500) ?? null,
        searchText,
      },
    });
  }

  private assertCanView(role: UserRole) {
    if (!isElevatedRole(role)) throw new ForbiddenException('Журнал действий доступен только владельцу и администраторам');
  }

  async list(companyId: string, role: UserRole, q: ActivityListQuery) {
    this.assertCanView(role);
    const page = Math.max(1, Number(q.page) || 1);
    const limit = Math.min(200, Math.max(1, Number(q.limit) || 50));

    const where: Prisma.UserActionLogWhereInput = { companyId };
    if (q.userId) where.userId = q.userId;
    if (q.projectId) where.projectId = q.projectId;
    if (q.section) where.section = q.section;
    if (q.status === 'ok') where.statusCode = { lt: 400 };
    if (q.status === 'error') where.statusCode = { gte: 400 };
    const from = q.from ? new Date(q.from) : null;
    const to = q.to ? new Date(q.to) : null;
    if ((from && !isNaN(+from)) || (to && !isNaN(+to))) {
      where.createdAt = {
        ...(from && !isNaN(+from) ? { gte: from } : {}),
        ...(to && !isNaN(+to) ? { lte: to } : {}),
      };
    }
    const search = q.search?.trim().toLowerCase();
    if (search) where.searchText = { contains: search };

    const [total, rows] = await Promise.all([
      this.prisma.userActionLog.count({ where }),
      this.prisma.userActionLog.findMany({ where, orderBy: { createdAt: 'desc' }, skip: (page - 1) * limit, take: limit }),
    ]);

    const userIds = [...new Set(rows.flatMap((r) => [r.userId, r.impersonatorId]).filter((x): x is string => !!x))];
    const projectIds = [...new Set(rows.map((r) => r.projectId).filter((x): x is string => !!x))];
    type LogUser = { id: string; firstName: string; lastName: string | null; email: string; role: UserRole; deletedAt: Date | null; companyId: string };
    const [users, projects] = await Promise.all([
      userIds.length
        ? this.prisma.user.findMany({
            where: { id: { in: userIds } },
            select: { id: true, firstName: true, lastName: true, email: true, role: true, deletedAt: true, companyId: true },
          })
        : Promise.resolve([] as LogUser[]),
      projectIds.length
        ? this.prisma.$queryRaw<Array<{ id: string; name: string }>>`
            SELECT id, name FROM "Project" WHERE "companyId" = ${companyId} AND id IN (${Prisma.join(projectIds)})`
        : Promise.resolve([] as Array<{ id: string; name: string }>),
    ]);
    const userMap = new Map(users.map((u) => [u.id, u]));
    const projectMap = new Map(projects.map((p) => [p.id, p.name]));

    const items = rows.map(({ searchText: _s, ...r }) => {
      const u = r.userId ? userMap.get(r.userId) : undefined;
      const imp = r.impersonatorId ? userMap.get(r.impersonatorId) : undefined;
      return {
        ...r,
        user: u
          ? {
              id: u.id,
              name: [u.firstName, u.lastName].filter(Boolean).join(' '),
              email: u.email,
              role: u.role,
              isDeleted: !!u.deletedAt,
            }
          : null,
        impersonator: imp ? { id: imp.id, name: [imp.firstName, imp.lastName].filter(Boolean).join(' '), email: imp.email } : null,
        projectName: r.projectId ? projectMap.get(r.projectId) ?? null : null,
      };
    });

    return { items, total, page, limit };
  }

  // Списки для фильтров: все сотрудники компании (включая удалённых — их действия остаются в
  // журнале), проекты (включая архивные) и разделы, которые реально встречаются в журнале.
  async filters(companyId: string, role: UserRole) {
    this.assertCanView(role);
    const [users, projects, sections] = await Promise.all([
      this.prisma.user.findMany({
        where: { companyId },
        select: { id: true, firstName: true, lastName: true, email: true, role: true, deletedAt: true },
        orderBy: [{ deletedAt: 'asc' }, { firstName: 'asc' }],
      }),
      this.prisma.$queryRaw<Array<{ id: string; name: string; archived: boolean }>>`
        SELECT id, name, ("deletedAt" IS NOT NULL) AS archived FROM "Project" WHERE "companyId" = ${companyId} ORDER BY name`,
      this.prisma.userActionLog.groupBy({ by: ['section'], where: { companyId }, _count: { _all: true } }),
    ]);
    return {
      users: users.map((u) => ({
        id: u.id,
        name: [u.firstName, u.lastName].filter(Boolean).join(' '),
        email: u.email,
        role: u.role,
        isDeleted: !!u.deletedAt,
      })),
      projects,
      sections: sections.map((s) => s.section).filter(Boolean).sort(),
    };
  }
}
