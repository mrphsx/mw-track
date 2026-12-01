'use client';

import { useEffect, useMemo, useState } from 'react';
import Link from 'next/link';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { isAxiosError } from 'axios';
import { format } from 'date-fns';
import { ru } from 'date-fns/locale';
import { Pencil, Repeat, Trash2, X } from 'lucide-react';
import { api } from '@/lib/api';
import { Switch } from '@/components/ui/switch';
import { STUDIO_CARD } from '../ui';

// Регулярные рассылки по расписанию (2026-11-05): видно, что идёт по расписанию, и выключается
// одним переключателем — сразу для всех проектов серии (их может быть очень много). Отдельный
// проект можно убрать из серии крестиком.

export interface RecurringRow {
  id: string;
  name: string;
  messageText: string;
  days: { day: number; time: string }[];
  timezone: string;
  isActive: boolean;
  nextRunAt: string | null;
  lastRunAt: string | null;
  lastRunError: string | null;
  runCount: number;
  createdAt: string;
  createdBy: { id: string; name: string } | null;
  projects: { id: string; name: string; archived: boolean }[];
  hiddenProjects: number;
  canEdit: boolean;
}

const DAY_SHORT = ['', 'Пн', 'Вт', 'Ср', 'Чт', 'Пт', 'Сб', 'Вс'];
const DAY_FULL = ['', 'Понедельник', 'Вторник', 'Среда', 'Четверг', 'Пятница', 'Суббота', 'Воскресенье'];
const FILTER_FIELD =
  'h-9 rounded-lg bg-white dark:bg-[#171F2B] border border-[#DCE1E8] dark:border-white/10 px-2.5 text-sm text-[#131A24] dark:text-[#E9EDF3] outline-none';

// Фильтры вкладки (2026-11-29: «нет фильтров как в остальных табах»). Серий немного, весь список
// уже загружен — фильтруем на клиенте.
interface RecurringFilters {
  q: string;
  projectId: string;
  createdBy: string;
  status: '' | 'on' | 'off' | 'error';
  day: string;
  nextFrom: string;
  nextTo: string;
}
const EMPTY_FILTERS: RecurringFilters = { q: '', projectId: '', createdBy: '', status: '', day: '', nextFrom: '', nextTo: '' };
const PROJECTS_PREVIEW = 4;

export function scheduleLabel(days: RecurringRow['days']) {
  return [...days].sort((a, b) => a.day - b.day).map((d) => `${DAY_SHORT[d.day]} ${d.time}`);
}

export function RecurringPushesPanel() {
  const queryClient = useQueryClient();
  const { data, isLoading } = useQuery({
    queryKey: ['pushes-recurring'],
    queryFn: async () => (await api.get<RecurringRow[]>('/pushes/recurring')).data,
  });
  const [filters, setFilters] = useState<RecurringFilters>(EMPTY_FILTERS);
  const [q, setQ] = useState('');
  useEffect(() => {
    const t = setTimeout(() => setFilters((f) => (f.q === q.trim() ? f : { ...f, q: q.trim() })), 200);
    return () => clearTimeout(t);
  }, [q]);
  const setFilter = (patch: Partial<RecurringFilters>) => setFilters((f) => ({ ...f, ...patch }));
  const activeFilters = Object.values(filters).filter(Boolean).length;
  const [expanded, setExpanded] = useState<Set<string>>(new Set());
  const [error, setError] = useState('');

  const refresh = () => {
    queryClient.invalidateQueries({ queryKey: ['pushes-recurring'] });
    setError('');
  };
  const onError = (err: unknown) => setError((isAxiosError(err) && err.response?.data?.error?.message) || 'Не удалось сохранить');
  const patch = useMutation({
    mutationFn: ({ id, body }: { id: string; body: Record<string, unknown> }) => api.patch(`/pushes/recurring/${id}`, body),
    onSuccess: refresh,
    onError,
  });
  const remove = useMutation({ mutationFn: (id: string) => api.delete(`/pushes/recurring/${id}`), onSuccess: refresh, onError });

  const projectOptions = useMemo(() => {
    const m = new Map<string, string>();
    for (const r of data ?? []) for (const p of r.projects) m.set(p.id, p.name);
    return Array.from(m.entries()).sort((a, b) => a[1].localeCompare(b[1]));
  }, [data]);
  const creatorOptions = useMemo(() => {
    const m = new Map<string, string>();
    for (const r of data ?? []) if (r.createdBy) m.set(r.createdBy.id, r.createdBy.name);
    return Array.from(m.entries()).sort((a, b) => a[1].localeCompare(b[1]));
  }, [data]);

  const rows = useMemo(() => {
    const needle = filters.q.toLowerCase();
    const from = filters.nextFrom ? new Date(`${filters.nextFrom}T00:00:00`).getTime() : null;
    const to = filters.nextTo ? new Date(`${filters.nextTo}T00:00:00`).getTime() + 86_400_000 : null;
    return (data ?? []).filter((r) => {
      if (needle && !r.name.toLowerCase().includes(needle) && !r.messageText.toLowerCase().includes(needle) && !r.projects.some((p) => p.name.toLowerCase().includes(needle)))
        return false;
      if (filters.projectId && !r.projects.some((p) => p.id === filters.projectId)) return false;
      if (filters.createdBy && (filters.createdBy === 'none' ? !!r.createdBy : r.createdBy?.id !== filters.createdBy)) return false;
      if (filters.status === 'on' && !r.isActive) return false;
      if (filters.status === 'off' && r.isActive) return false;
      if (filters.status === 'error' && !r.lastRunError) return false;
      if (filters.day && !r.days.some((d) => String(d.day) === filters.day)) return false;
      if (from !== null || to !== null) {
        if (!r.nextRunAt) return false;
        const t = new Date(r.nextRunAt).getTime();
        if (from !== null && t < from) return false;
        if (to !== null && t >= to) return false;
      }
      return true;
    });
  }, [data, filters]);
  const activeCount = (data ?? []).filter((r) => r.isActive).length;

  if (isLoading) return <p className="text-sm text-[#5F6B7A] dark:text-[#92A0AF]">Загрузка…</p>;
  if (!data?.length) {
    return (
      <div className={`${STUDIO_CARD} p-8 text-center text-sm text-[#5F6B7A] dark:text-[#92A0AF]`}>
        Регулярных рассылок пока нет. Создайте рассылку и выберите «Регулярно по дням недели».
      </div>
    );
  }

  return (
    <div className="space-y-3">
      <div className={`${STUDIO_CARD} p-3 flex flex-wrap items-end gap-2`}>
        <label className="flex flex-col gap-1 min-w-[180px] flex-1">
          <span className="text-xs text-[#5F6B7A] dark:text-[#92A0AF]">Поиск</span>
          <input value={q} onChange={(e) => setQ(e.target.value)} placeholder="Название, текст или проект…" className={FILTER_FIELD} />
        </label>
        <label className="flex flex-col gap-1">
          <span className="text-xs text-[#5F6B7A] dark:text-[#92A0AF]">Проект</span>
          <select value={filters.projectId} onChange={(e) => setFilter({ projectId: e.target.value })} className={`${FILTER_FIELD} max-w-[220px]`}>
            <option value="">Все проекты</option>
            {projectOptions.map(([id, name]) => (
              <option key={id} value={id}>
                {name}
              </option>
            ))}
          </select>
        </label>
        <label className="flex flex-col gap-1">
          <span className="text-xs text-[#5F6B7A] dark:text-[#92A0AF]">Создал</span>
          <select value={filters.createdBy} onChange={(e) => setFilter({ createdBy: e.target.value })} className={`${FILTER_FIELD} max-w-[220px]`}>
            <option value="">Все</option>
            {creatorOptions.map(([id, name]) => (
              <option key={id} value={id}>
                {name}
              </option>
            ))}
            <option value="none">Неизвестно</option>
          </select>
        </label>
        <label className="flex flex-col gap-1">
          <span className="text-xs text-[#5F6B7A] dark:text-[#92A0AF]">Статус</span>
          <select value={filters.status} onChange={(e) => setFilter({ status: e.target.value as RecurringFilters['status'] })} className={FILTER_FIELD}>
            <option value="">Любой</option>
            <option value="on">Включена</option>
            <option value="off">Выключена</option>
            <option value="error">С ошибкой последнего запуска</option>
          </select>
        </label>
        <label className="flex flex-col gap-1">
          <span className="text-xs text-[#5F6B7A] dark:text-[#92A0AF]">День недели</span>
          <select value={filters.day} onChange={(e) => setFilter({ day: e.target.value })} className={FILTER_FIELD}>
            <option value="">Любой</option>
            {[1, 2, 3, 4, 5, 6, 7].map((d) => (
              <option key={d} value={String(d)}>
                {DAY_FULL[d]}
              </option>
            ))}
          </select>
        </label>
        <label className="flex flex-col gap-1">
          <span className="text-xs text-[#5F6B7A] dark:text-[#92A0AF]">Следующая отправка</span>
          <span className="flex items-center gap-1.5">
            <input type="date" value={filters.nextFrom} onChange={(e) => setFilter({ nextFrom: e.target.value })} className={FILTER_FIELD} />
            <span className="text-[#5F6B7A]">—</span>
            <input type="date" value={filters.nextTo} onChange={(e) => setFilter({ nextTo: e.target.value })} className={FILTER_FIELD} />
          </span>
        </label>
        {activeFilters > 0 && (
          <button
            type="button"
            onClick={() => {
              setFilters(EMPTY_FILTERS);
              setQ('');
            }}
            className="h-9 px-3 text-sm text-[#1F4E9C] dark:text-[#7BA9EE] hover:underline"
          >
            Сбросить
          </button>
        )}
      </div>
      <div className="text-sm text-[#5F6B7A] dark:text-[#92A0AF]">
        {activeFilters > 0 ? (
          <>
            Найдено по фильтрам: <b className="text-[#131A24] dark:text-[#E9EDF3] tabular-nums">{rows.length}</b> из {data.length}
          </>
        ) : (
          <>
            Всего серий: <b className="text-[#131A24] dark:text-[#E9EDF3] tabular-nums">{data.length}</b> · включено {activeCount}
          </>
        )}
      </div>
      {error && <p className="text-sm text-red-600 dark:text-red-400">{error}</p>}

      {rows.map((r) => {
        const open = expanded.has(r.id);
        const shown = open ? r.projects : r.projects.slice(0, PROJECTS_PREVIEW);
        return (
          <div key={r.id} className={`${STUDIO_CARD} p-4 space-y-3 ${r.isActive ? '' : 'opacity-70'}`}>
            <div className="flex items-start gap-3 flex-wrap">
              <Repeat className={`w-5 h-5 mt-0.5 shrink-0 ${r.isActive ? 'text-[#1F7A6C] dark:text-[#6FCBBA]' : 'text-[#5F6B7A]'}`} />
              <div className="min-w-0 flex-1">
                <div className="font-semibold text-[#131A24] dark:text-[#E9EDF3] truncate">{r.name}</div>
                <div className="mt-1 flex flex-wrap gap-1">
                  {scheduleLabel(r.days).map((d) => (
                    <span key={d} className="rounded-md bg-[#1F4E9C]/10 dark:bg-[#7BA9EE]/15 px-1.5 py-0.5 text-xs font-medium text-[#1F4E9C] dark:text-[#7BA9EE]">
                      {d}
                    </span>
                  ))}
                  <span className="text-xs text-[#5F6B7A] dark:text-[#92A0AF] self-center">· {r.timezone}</span>
                </div>
              </div>
              {r.canEdit && (
                <Link
                  href={`/pushes/recurring/${r.id}/edit`}
                  className="inline-flex items-center gap-1 shrink-0 rounded-lg border border-[#DCE1E8] dark:border-white/10 px-2.5 py-1 text-sm text-[#131A24] dark:text-[#E9EDF3] hover:bg-[#F3F5F8] dark:hover:bg-white/5"
                >
                  <Pencil className="w-3.5 h-3.5" /> Изменить
                </Link>
              )}
              {r.canEdit && (
                <label className="flex items-center gap-2 text-sm font-medium cursor-pointer shrink-0">
                  <Switch
                    checked={r.isActive}
                    disabled={patch.isPending}
                    onCheckedChange={(v) => patch.mutate({ id: r.id, body: { isActive: v } })}
                  />
                  <span className={r.isActive ? 'text-[#1F7A6C] dark:text-[#6FCBBA]' : 'text-[#5F6B7A] dark:text-[#92A0AF]'}>
                    {r.isActive ? 'Включена' : 'Выключена'}
                  </span>
                </label>
              )}
            </div>

            <div className="text-sm text-[#5F6B7A] dark:text-[#92A0AF] flex flex-wrap gap-x-4 gap-y-1">
              <span>
                Следующая:{' '}
                <b className="text-[#131A24] dark:text-[#E9EDF3]">
                  {r.isActive && r.nextRunAt ? format(new Date(r.nextRunAt), 'EEEEEE, d MMM, HH:mm', { locale: ru }) : '— выключена'}
                </b>
              </span>
              <span>
                Отправок: <b className="text-[#131A24] dark:text-[#E9EDF3]">{r.runCount}</b>
                {r.lastRunAt && ` · последняя ${format(new Date(r.lastRunAt), 'd MMM, HH:mm', { locale: ru })}`}
              </span>
              {r.createdBy && <span>Создал: {r.createdBy.name}</span>}
            </div>
            {r.lastRunError && <p className="text-xs text-amber-700 dark:text-amber-400">{r.lastRunError}</p>}

            <div className="flex flex-wrap items-center gap-1.5">
              <span className="text-xs text-[#5F6B7A] dark:text-[#92A0AF]">
                Проекты ({r.projects.length + r.hiddenProjects}):
              </span>
              {shown.map((p) => (
                <span
                  key={p.id}
                  className="inline-flex items-center gap-1 rounded-full border border-[#DCE1E8] dark:border-white/10 px-2 py-0.5 text-xs text-[#131A24] dark:text-[#E9EDF3]"
                >
                  {p.name}
                  {p.archived && <span className="text-[#5F6B7A]">(архив)</span>}
                  {r.canEdit && r.projects.length + r.hiddenProjects > 1 && (
                    <button
                      type="button"
                      title="Убрать проект из этой рассылки"
                      onClick={() =>
                        confirm(`Убрать «${p.name}» из рассылки «${r.name}»?`) &&
                        patch.mutate({ id: r.id, body: { projectIds: r.projects.filter((x) => x.id !== p.id).map((x) => x.id) } })
                      }
                      className="text-[#5F6B7A] hover:text-red-600"
                    >
                      <X className="w-3 h-3" />
                    </button>
                  )}
                </span>
              ))}
              {r.projects.length > PROJECTS_PREVIEW && (
                <button
                  type="button"
                  onClick={() =>
                    setExpanded((prev) => {
                      const next = new Set(prev);
                      if (open) next.delete(r.id);
                      else next.add(r.id);
                      return next;
                    })
                  }
                  className="text-xs font-medium text-[#1F4E9C] dark:text-[#7BA9EE] hover:underline"
                >
                  {open ? 'Свернуть' : `+${r.projects.length - PROJECTS_PREVIEW} ещё`}
                </button>
              )}
              {r.hiddenProjects > 0 && <span className="text-xs text-[#5F6B7A]">+{r.hiddenProjects} без доступа</span>}
              {r.canEdit && (
                <button
                  type="button"
                  onClick={() => confirm(`Удалить регулярную рассылку «${r.name}»? Уже отправленные рассылки останутся в истории.`) && remove.mutate(r.id)}
                  className="ml-auto inline-flex items-center gap-1 text-xs text-[#5F6B7A] dark:text-[#92A0AF] hover:text-red-600"
                >
                  <Trash2 className="w-3.5 h-3.5" /> Удалить
                </button>
              )}
            </div>
          </div>
        );
      })}
      {rows.length === 0 && <p className="text-sm text-[#5F6B7A] dark:text-[#92A0AF]">По фильтрам ничего не найдено.</p>}
    </div>
  );
}
