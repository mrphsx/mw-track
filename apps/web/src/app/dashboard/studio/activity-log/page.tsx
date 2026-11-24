'use client';

// Журнал действий сотрудников (запрос пользователя 2026-11-24: "добавь логирование всех событий,
// чтобы в будущем понимать кто что делал"). Данные пишет ActivityLogInterceptor в API: каждое
// изменение, входы и выгрузки. Видят владелец, админы и супер-админ.
import { Fragment, useEffect, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { format } from 'date-fns';
import { ChevronDown, ChevronRight, Search, ShieldAlert } from 'lucide-react';
import { api } from '@/lib/api';
import { useAuthStore } from '@/store/auth.store';
import { isElevatedUser } from '@/lib/permissions';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { SearchableSelect } from '@/components/ui/searchable-select';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { STUDIO_CARD } from '../ui';
import { activityLabel, sectionLabel, TARGET_TYPE_LABELS } from '@/lib/activity-log-labels';

interface Target {
  type: string;
  id: string;
  label: string | null;
  projectId?: string | null;
}

interface LogItem {
  id: string;
  createdAt: string;
  method: string;
  route: string;
  section: string;
  path: string;
  params: Record<string, unknown> | null;
  query: Record<string, unknown> | null;
  body: unknown;
  targets: Target[] | null;
  statusCode: number;
  errorMessage: string | null;
  durationMs: number;
  ip: string | null;
  userAgent: string | null;
  projectId: string | null;
  projectName: string | null;
  user: { id: string; name: string; email: string; role: string; isDeleted: boolean } | null;
  impersonator: { id: string; name: string; email: string } | null;
}

interface LogResponse {
  items: LogItem[];
  total: number;
  page: number;
  limit: number;
}

interface FiltersResponse {
  users: Array<{ id: string; name: string; email: string; role: string; isDeleted: boolean }>;
  projects: Array<{ id: string; name: string; archived: boolean }>;
  sections: string[];
}

const ROLE_LABELS: Record<string, string> = {
  OWNER: 'Владелец',
  ADMIN: 'Админ',
  SUPER_ADMIN: 'Супер-админ',
  OPERATOR_ADMIN: 'Тимлид',
  BUYER: 'Баер',
  OPERATOR: 'Оператор',
};

const STATUS_LABELS: Record<string, string> = { all: 'Все', ok: 'Успешные', error: 'С ошибкой' };
const LIMIT = 50;

function JsonBlock({ title, value }: { title: string; value: unknown }) {
  if (value === null || value === undefined) return null;
  if (typeof value === 'object' && Object.keys(value as object).length === 0) return null;
  return (
    <div className="min-w-0">
      <div className="text-xs font-medium text-muted-foreground mb-1">{title}</div>
      <pre className="text-xs whitespace-pre-wrap break-all rounded-md bg-[#F1F4F8] dark:bg-[#0F1620] p-2 max-h-80 overflow-auto">
        {JSON.stringify(value, null, 2)}
      </pre>
    </div>
  );
}

export default function StudioActivityLogPage() {
  const user = useAuthStore((s) => s.user);
  const allowed = isElevatedUser(user);

  const [page, setPage] = useState(1);
  const [userId, setUserId] = useState<string | undefined>();
  const [projectId, setProjectId] = useState<string | undefined>();
  const [section, setSection] = useState<string | undefined>();
  const [status, setStatus] = useState<'all' | 'ok' | 'error'>('all');
  const [fromDate, setFromDate] = useState('');
  const [toDate, setToDate] = useState('');
  const [searchInput, setSearchInput] = useState('');
  const [search, setSearch] = useState('');
  const [expanded, setExpanded] = useState<string | null>(null);

  useEffect(() => {
    const t = setTimeout(() => setSearch(searchInput.trim()), 300);
    return () => clearTimeout(t);
  }, [searchInput]);
  useEffect(() => setPage(1), [userId, projectId, section, status, fromDate, toDate, search]);

  const filters = useQuery({
    queryKey: ['activity-log-filters'],
    queryFn: async () => (await api.get<FiltersResponse>('/activity-log/filters')).data,
    enabled: allowed,
  });

  const { data, isLoading, isFetching } = useQuery({
    queryKey: ['activity-log', page, userId, projectId, section, status, fromDate, toDate, search],
    queryFn: async () =>
      (
        await api.get<LogResponse>('/activity-log', {
          params: {
            page,
            limit: LIMIT,
            userId,
            projectId,
            section,
            status: status === 'all' ? undefined : status,
            // Даты из полей — локальные сутки браузера, на сервер уходят точные моменты.
            from: fromDate ? new Date(`${fromDate}T00:00:00`).toISOString() : undefined,
            to: toDate ? new Date(`${toDate}T23:59:59.999`).toISOString() : undefined,
            search: search || undefined,
          },
        })
      ).data,
    enabled: allowed,
  });

  if (!allowed) {
    return (
      <div className="p-6">
        <div className={`${STUDIO_CARD} p-6 flex items-center gap-3 text-sm`}>
          <ShieldAlert className="w-5 h-5 text-muted-foreground" />
          Журнал действий доступен только владельцу и администраторам.
        </div>
      </div>
    );
  }

  const totalPages = data ? Math.max(1, Math.ceil(data.total / data.limit)) : 1;
  const userOptions = (filters.data?.users ?? []).map((u) => ({
    value: u.id,
    label: `${u.name || u.email}${u.isDeleted ? ' (удалён)' : ''}`,
    keywords: [u.email],
  }));
  const projectOptions = (filters.data?.projects ?? []).map((p) => ({
    value: p.id,
    label: `${p.name}${p.archived ? ' (архив)' : ''}`,
  }));
  const sectionOptions = (filters.data?.sections ?? []).map((s) => ({ value: s, label: sectionLabel(s) }));
  const hasFilters = !!(userId || projectId || section || status !== 'all' || fromDate || toDate || searchInput);

  return (
    <div className="p-4 md:p-6 space-y-4 min-w-0">
      <div>
        <h1 className="text-2xl font-semibold text-[#131A24] dark:text-[#E9EDF3]">Журнал действий</h1>
        <p className="text-sm text-muted-foreground mt-1">
          Кто, что и когда менял в CRM: создание, изменение и удаление, входы, выгрузки данных. Записи хранятся год.
          Пароли и токены в журнал не попадают.
        </p>
      </div>

      <div className={`${STUDIO_CARD} p-4`}>
        <div className="grid gap-3 grid-cols-1 sm:grid-cols-2 xl:grid-cols-4">
          <SearchableSelect
            options={userOptions}
            value={userId}
            onChange={setUserId}
            placeholder="Все сотрудники"
            searchPlaceholder="Имя или email"
            emptyLabel="Все сотрудники"
          />
          <SearchableSelect
            options={projectOptions}
            value={projectId}
            onChange={setProjectId}
            placeholder="Все проекты"
            searchPlaceholder="Название проекта"
            emptyLabel="Все проекты"
          />
          <SearchableSelect
            options={sectionOptions}
            value={section}
            onChange={setSection}
            placeholder="Все разделы"
            searchPlaceholder="Раздел"
            emptyLabel="Все разделы"
          />
          <Select value={status} onValueChange={(v) => setStatus((v as 'all' | 'ok' | 'error') ?? 'all')}>
            <SelectTrigger className="w-full">
              <SelectValue>{(v: string) => STATUS_LABELS[v] ?? 'Все'}</SelectValue>
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="all">Все</SelectItem>
              <SelectItem value="ok">Успешные</SelectItem>
              <SelectItem value="error">С ошибкой</SelectItem>
            </SelectContent>
          </Select>
          <div className="flex items-center gap-2 min-w-0">
            <span className="text-sm text-muted-foreground shrink-0">с</span>
            <Input type="date" value={fromDate} onChange={(e) => setFromDate(e.target.value)} className="min-w-0" />
          </div>
          <div className="flex items-center gap-2 min-w-0">
            <span className="text-sm text-muted-foreground shrink-0">по</span>
            <Input type="date" value={toDate} onChange={(e) => setToDate(e.target.value)} className="min-w-0" />
          </div>
          <div className="relative sm:col-span-2">
            <Search className="absolute left-2.5 top-1/2 -translate-y-1/2 w-4 h-4 text-muted-foreground" />
            <Input
              placeholder="Поиск: домен, путь, название, id…"
              value={searchInput}
              onChange={(e) => setSearchInput(e.target.value)}
              className="pl-8"
            />
          </div>
        </div>
        <div className="flex items-center justify-between mt-3 text-sm text-muted-foreground">
          <span>{data ? `Найдено: ${data.total.toLocaleString('ru-RU')}` : ' '}</span>
          {hasFilters && (
            <button
              type="button"
              className="underline"
              onClick={() => {
                setUserId(undefined);
                setProjectId(undefined);
                setSection(undefined);
                setStatus('all');
                setFromDate('');
                setToDate('');
                setSearchInput('');
              }}
            >
              Сбросить фильтры
            </button>
          )}
        </div>
      </div>

      <div className={`${STUDIO_CARD} overflow-hidden ${isFetching && !isLoading ? 'opacity-70' : ''}`}>
        {isLoading ? (
          <p className="p-6 text-sm text-muted-foreground">Загрузка…</p>
        ) : !data || data.items.length === 0 ? (
          <p className="p-6 text-sm text-muted-foreground">Записей нет.</p>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-sm">
              <thead>
                <tr className="text-left text-xs text-muted-foreground border-b border-black/5 dark:border-white/10">
                  <th className="px-4 py-2 w-6" />
                  <th className="px-2 py-2 whitespace-nowrap">Время</th>
                  <th className="px-2 py-2">Сотрудник</th>
                  <th className="px-2 py-2">Действие</th>
                  <th className="px-2 py-2">Объекты</th>
                  <th className="px-2 py-2">Проект</th>
                </tr>
              </thead>
              <tbody>
                {data.items.map((item) => {
                  const open = expanded === item.id;
                  const failed = item.statusCode >= 400;
                  return (
                    <Fragment key={item.id}>
                      <tr
                        className="border-b border-black/5 dark:border-white/5 align-top cursor-pointer hover:bg-black/[0.02] dark:hover:bg-white/[0.03]"
                        onClick={() => setExpanded(open ? null : item.id)}
                      >
                        <td className="px-4 py-2.5 text-muted-foreground">
                          {open ? <ChevronDown className="w-4 h-4" /> : <ChevronRight className="w-4 h-4" />}
                        </td>
                        <td className="px-2 py-2.5 whitespace-nowrap text-muted-foreground">
                          {format(new Date(item.createdAt), 'dd.MM.yyyy HH:mm:ss')}
                        </td>
                        <td className="px-2 py-2.5 min-w-[160px]">
                          {item.user ? (
                            <>
                              <div className={item.user.isDeleted ? 'text-red-500' : ''}>{item.user.name || item.user.email}</div>
                              <div className="text-xs text-muted-foreground">
                                {ROLE_LABELS[item.user.role] ?? item.user.role}
                                {item.user.isDeleted ? ' · удалён' : ''}
                              </div>
                            </>
                          ) : (
                            <span className="text-muted-foreground">—</span>
                          )}
                          {item.impersonator && (
                            <div className="text-xs text-amber-600 dark:text-amber-400 mt-0.5">
                              из админки: {item.impersonator.name || item.impersonator.email}
                            </div>
                          )}
                        </td>
                        <td className="px-2 py-2.5 min-w-[200px]">
                          <div className={failed ? 'text-red-600 dark:text-red-400' : ''}>
                            {activityLabel(item.method, item.route, item.section)}
                          </div>
                          {failed && (
                            <div className="text-xs text-red-600/80 dark:text-red-400/80 mt-0.5 break-words">
                              Ошибка {item.statusCode}
                              {item.errorMessage ? `: ${item.errorMessage}` : ''}
                            </div>
                          )}
                        </td>
                        <td className="px-2 py-2.5 min-w-[220px]">
                          {item.targets && item.targets.length > 0 ? (
                            <div className="space-y-0.5">
                              {item.targets.map((t) => (
                                <div key={`${t.type}:${t.id}`} className="break-words">
                                  <span className="text-xs text-muted-foreground">{TARGET_TYPE_LABELS[t.type] ?? t.type}: </span>
                                  {t.label ?? <span className="text-xs text-muted-foreground font-mono">{t.id}</span>}
                                </div>
                              ))}
                            </div>
                          ) : (
                            <span className="text-muted-foreground">—</span>
                          )}
                        </td>
                        <td className="px-2 py-2.5 min-w-[140px]">{item.projectName ?? <span className="text-muted-foreground">—</span>}</td>
                      </tr>
                      {open && (
                        <tr className="border-b border-black/5 dark:border-white/5">
                          <td />
                          <td colSpan={5} className="px-2 pb-4 pt-1">
                            <div className="text-xs text-muted-foreground space-y-0.5 mb-3 break-all">
                              <div>
                                <span className="font-mono">{item.method} {item.path}</span> · ответ {item.statusCode} · {item.durationMs} мс
                              </div>
                              {item.user && <div>Email: {item.user.email}</div>}
                              {item.ip && <div>IP: {item.ip}</div>}
                              {item.userAgent && <div>Браузер: {item.userAgent}</div>}
                            </div>
                            <div className="grid gap-3 md:grid-cols-2">
                              <JsonBlock title="Отправленные данные" value={item.body} />
                              <JsonBlock title="Параметры адреса" value={item.params} />
                              <JsonBlock title="Параметры запроса" value={item.query} />
                              <JsonBlock title="Объекты" value={item.targets} />
                            </div>
                          </td>
                        </tr>
                      )}
                    </Fragment>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </div>

      {totalPages > 1 && (
        <div className="flex items-center justify-end gap-2">
          <Button variant="outline" size="sm" disabled={page <= 1} onClick={() => setPage((p) => p - 1)}>
            Назад
          </Button>
          <span className="text-sm text-muted-foreground">
            {page} / {totalPages}
          </span>
          <Button variant="outline" size="sm" disabled={page >= totalPages} onClick={() => setPage((p) => p + 1)}>
            Далее
          </Button>
        </div>
      )}
    </div>
  );
}
