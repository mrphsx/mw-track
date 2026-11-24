// Чистые правила журнала действий (запрос пользователя 2026-11-24): что пишем, что вырезаем из
// тела запроса, как называем раздел. Без зависимостей от Nest/Prisma — чтобы проверять отдельно.

// Шум, а не действия: обновление сессии, «печатает…», отметки «прочитано», предпросмотры и
// переводы. Каждый из них — десятки-сотни запросов в день, ничего не меняющих в данных.
const SKIP_ROUTES = new Set([
  'POST /auth/refresh',
  'POST /chat/conversations/:id/typing',
  'POST /chat/conversations/:id/read',
  'POST /chat/messages/:id/translate',
  'POST /chat/translate',
  'POST /chat/broadcasts/count',
  'POST /pushes/preview-audience',
  'POST /projects/:projectId/personal-broadcasts/preview-audience',
  'POST /landings/builder/preview',
  'POST /notices/:id/read',
  'POST /notices/clear',
  'POST /channels/check-bot-token',
]);

// Публичные/машинные входы — у них нет сотрудника: трекинг, вебхуки, внешний API, рендер лендингов.
const SKIP_PREFIXES = ['/track/', '/webhooks/', '/ext/', '/billing/webhooks/', '/internal/', '/health', '/tg-redirect'];

// Чтения не пишем (опросы чата каждые 3-5 секунд утопили бы журнал), кроме выгрузок данных наружу.
const LOGGED_GET = /\/(export|download)/;

// Публичные маршруты, после которых сотрудник становится известен из ответа (вход в систему).
export const LOGIN_ROUTES = new Set([
  'POST /auth/login',
  'POST /auth/register',
  'POST /auth/telegram/miniapp',
  'POST /auth/exchange-impersonation-code',
  'POST /team-invites/:token/accept',
]);

export function routeKey(method: string, route: string): string {
  return `${method.toUpperCase()} ${route}`;
}

export function shouldLog(method: string, route: string): boolean {
  const m = method.toUpperCase();
  if (SKIP_PREFIXES.some((p) => route.startsWith(p))) return false;
  if (SKIP_ROUTES.has(routeKey(m, route))) return false;
  if (m === 'GET') return LOGGED_GET.test(route);
  return m === 'POST' || m === 'PUT' || m === 'PATCH' || m === 'DELETE';
}

// Раздел для фильтра: у вложенных маршрутов проекта (/projects/:projectId/clients/...) — вложенная
// сущность, иначе первый сегмент.
export function sectionOf(route: string): string {
  const parts = route.split('/').filter(Boolean);
  if (parts[0] === 'projects' && parts[1]?.startsWith(':') && parts[2] && !parts[2].startsWith(':')) return parts[2];
  return parts[0] ?? '';
}

const SECRET_KEY = /pass(word)?|token|secret|api[-_]?key|initdata|cookie|authorization|session|hash/i;
// Код из Telegram при подключении личного аккаунта и коды входа — тоже секрет, но ключ `code`
// у шаблонов чата (#code) обычный, поэтому маскируем его только на маршрутах входа/подключения.
const CODE_SENSITIVE_ROUTE = /personal-connect|\/auth\//;

const MAX_STRING = 1000;
const MAX_ARRAY = 50;
const MAX_DEPTH = 6;
const MAX_JSON = 20_000;

function sanitizeValue(value: unknown, route: string, depth: number): unknown {
  if (value === null || value === undefined) return value ?? null;
  if (typeof value === 'string') {
    return value.length > MAX_STRING ? `${value.slice(0, MAX_STRING)}… (+${value.length - MAX_STRING} симв.)` : value;
  }
  if (typeof value === 'number' || typeof value === 'boolean') return value;
  if (depth >= MAX_DEPTH) return '[…]';
  if (Array.isArray(value)) {
    const items = value.slice(0, MAX_ARRAY).map((v) => sanitizeValue(v, route, depth + 1));
    if (value.length > MAX_ARRAY) items.push(`… ещё ${value.length - MAX_ARRAY}`);
    return items;
  }
  if (typeof value === 'object') {
    if (Buffer.isBuffer(value)) return `[файл ${value.length} байт]`;
    const out: Record<string, unknown> = {};
    for (const [key, v] of Object.entries(value as Record<string, unknown>)) {
      if (SECRET_KEY.test(key) || (key === 'code' && CODE_SENSITIVE_ROUTE.test(route))) {
        out[key] = v === null || v === undefined || v === '' ? v ?? null : '***';
      } else {
        out[key] = sanitizeValue(v, route, depth + 1);
      }
    }
    return out;
  }
  return String(value);
}

export function sanitizePayload(value: unknown, route: string): unknown {
  if (value === null || value === undefined) return null;
  if (typeof value === 'object' && !Array.isArray(value) && Object.keys(value as object).length === 0) return null;
  const clean = sanitizeValue(value, route, 0);
  const json = JSON.stringify(clean);
  if (json && json.length > MAX_JSON) return { truncated: true, preview: json.slice(0, MAX_JSON) };
  return clean;
}

export interface UploadedFileInfo {
  name: string;
  size: number;
  type: string;
}

export function describeFiles(req: { file?: any; files?: any }): UploadedFileInfo[] {
  const list: any[] = [];
  if (req.file) list.push(req.file);
  if (Array.isArray(req.files)) list.push(...req.files);
  else if (req.files && typeof req.files === 'object') for (const arr of Object.values(req.files)) if (Array.isArray(arr)) list.push(...arr);
  return list.slice(0, 20).map((f) => ({ name: String(f.originalname ?? ''), size: Number(f.size ?? 0), type: String(f.mimetype ?? '') }));
}

// payload access-токена без проверки подписи — только для собственного ответа /auth/exchange-impersonation-code,
// чтобы достать imp (кто из админки вошёл).
export function decodeJwtPayload(token: unknown): Record<string, unknown> | null {
  if (typeof token !== 'string') return null;
  const part = token.split('.')[1];
  if (!part) return null;
  try {
    return JSON.parse(Buffer.from(part, 'base64url').toString('utf8'));
  } catch {
    return null;
  }
}
