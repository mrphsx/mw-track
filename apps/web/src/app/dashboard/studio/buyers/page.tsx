'use client';

import { Fragment, useMemo, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { ChevronDown, ChevronRight, Search } from 'lucide-react';
import { api } from '@/lib/api';
import { useAuthStore } from '@/store/auth.store';
import { toApiPeriodParams, useAudiencePeriodQueryState } from '@/lib/use-audience-period';
import { StudioAudiencePeriodPicker } from '../audience/period-picker';

// Все баеры по всем проектам за выбранный период (запрос пользователя 2026-11-27: "статистику
// каждого баера по всем проектам по конкретному периоду — касса, ПДП, диалоги"). Только владелец.
// Цифры считает тот же хелпер, что топ-5 на главной (ProjectsService.getCompanyBuyersStats).

interface Row {
  clients: number;
  dialogues: number;
  fd: number;
  rd: number;
  revenue: number;
}
interface ProjectRow extends Row {
  projectId: string;
  projectName: string;
}
interface BuyerRow extends Row {
  buyerId: string;
  name: string;
  email: string | null;
  role: string | null;
  isDeleted: boolean;
  projects: ProjectRow[];
}
interface Response {
  buyers: BuyerRow[] | null;
  unattributed: (Row & { projects: ProjectRow[] }) | null;
}

type SortKey = 'name' | 'clients' | 'dialogues' | 'fd' | 'rd' | 'revenue' | 'fdRate';

const ROLE_LABEL: Record<string, string> = { OWNER: 'Владелец', ADMIN: 'Админ', OPERATOR_ADMIN: 'Тимлид', OPERATOR: 'Оператор' };

function money(v: number) {
  return `$${v.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}
function rate(part: number, whole: number) {
  return whole > 0 ? `${((part / whole) * 100).toFixed(1)}%` : '—';
}
function sum(rows: Row[]): Row {
  return rows.reduce(
    (a, r) => ({ clients: a.clients + r.clients, dialogues: a.dialogues + r.dialogues, fd: a.fd + r.fd, rd: a.rd + r.rd, revenue: a.revenue + r.revenue }),
    { clients: 0, dialogues: 0, fd: 0, rd: 0, revenue: 0 },
  );
}

const MUTED = 'text-[#5F6B7A] dark:text-[#92A0AF]';
const CELL = 'px-3 py-2.5 text-right tabular-nums whitespace-nowrap';

function Cells({ row, strong }: { row: Row; strong?: boolean }) {
  return (
    <>
      <td className={CELL}>{row.clients}</td>
      <td className={CELL}>{row.dialogues}</td>
      <td className={`${CELL} ${MUTED}`}>{rate(row.dialogues, row.clients)}</td>
      <td className={CELL}>{row.fd}</td>
      <td className={`${CELL} ${MUTED}`}>{rate(row.fd, row.clients)}</td>
      <td className={CELL}>{row.rd}</td>
      <td className={`${CELL} ${strong ? 'font-semibold' : ''}`}>{money(row.revenue)}</td>
      <td className={`${CELL} ${MUTED}`}>{row.fd + row.rd > 0 ? money(row.revenue / (row.fd + row.rd)) : '—'}</td>
    </>
  );
}

export default function StudioBuyersPage() {
  const user = useAuthStore((s) => s.user);
  const isOwner = user?.role === 'OWNER';
  const [period, setPeriod] = useAudiencePeriodQueryState('30d');
  const periodReady = period.period !== 'custom' || (!!period.from && !!period.to);
  const params = toApiPeriodParams(period);
  const [search, setSearch] = useState('');
  const [sort, setSort] = useState<{ key: SortKey; desc: boolean }>({ key: 'revenue', desc: true });
  const [open, setOpen] = useState<Set<string>>(new Set());
  const [hideEmpty, setHideEmpty] = useState(true);

  const { data, isLoading, isError } = useQuery({
    queryKey: ['company-buyers-stats', params],
    queryFn: async () => (await api.get<Response>('/projects/company-stats/buyers', { params })).data,
    enabled: isOwner && periodReady,
  });

  const rows = useMemo(() => {
    const q = search.trim().toLowerCase();
    const list = (data?.buyers ?? []).filter((b) => {
      if (hideEmpty && b.clients === 0 && b.dialogues === 0 && b.fd === 0 && b.rd === 0 && b.revenue === 0) return false;
      return !q || b.name.toLowerCase().includes(q) || (b.email ?? '').toLowerCase().includes(q);
    });
    const val = (b: BuyerRow): number | string =>
      sort.key === 'name' ? b.name.toLowerCase() : sort.key === 'fdRate' ? (b.clients ? b.fd / b.clients : -1) : b[sort.key];
    return [...list].sort((a, b) => {
      const x = val(a);
      const y = val(b);
      const cmp = x < y ? -1 : x > y ? 1 : 0;
      return sort.desc ? -cmp : cmp;
    });
  }, [data, search, sort, hideEmpty]);

  const total = useMemo(() => {
    const all = [...(data?.buyers ?? []), ...(data?.unattributed ? [data.unattributed] : [])];
    return sum(all);
  }, [data]);

  const toggle = (id: string) =>
    setOpen((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });

  if (!isOwner) {
    return <p className={`text-sm ${MUTED}`}>Эта страница доступна только владельцу компании.</p>;
  }

  const Th = ({ k, children, left }: { k: SortKey; children: React.ReactNode; left?: boolean }) => (
    <th className={`px-3 py-2.5 font-medium whitespace-nowrap ${left ? 'text-left' : 'text-right'}`}>
      <button
        type="button"
        onClick={() => setSort((s) => ({ key: k, desc: s.key === k ? !s.desc : k !== 'name' }))}
        className="inline-flex items-center gap-1 hover:text-[#131A24] dark:hover:text-[#E9EDF3]"
      >
        {children}
        {sort.key === k && <span>{sort.desc ? '↓' : '↑'}</span>}
      </button>
    </th>
  );

  return (
    <div className="space-y-6">
      <div>
        <h1 className="text-2xl sm:text-3xl font-bold text-[#131A24] dark:text-[#E9EDF3] tracking-tight">Баеры</h1>
        <p className={`text-sm mt-1.5 ${MUTED}`}>
          Все баеры по всем проектам за выбранный период. Каждый проект считается в своём часовом поясе, цифры совпадают с главной и
          страницами проектов.
        </p>
      </div>

      <div className="flex flex-wrap items-center gap-3">
        <div className="relative">
          <Search className={`absolute left-3 top-1/2 -translate-y-1/2 w-4 h-4 ${MUTED}`} />
          <input
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            placeholder="Поиск по имени или email"
            className="h-9 w-64 max-w-full rounded-full border border-[#DCE1E8] dark:border-white/10 bg-white dark:bg-[#171F2B] pl-9 pr-3 text-sm text-[#131A24] dark:text-[#E9EDF3] outline-none focus:border-[#1F4E9C] dark:focus:border-[#7BA9EE]"
          />
        </div>
        <label className={`flex items-center gap-2 text-sm ${MUTED} cursor-pointer`}>
          <input type="checkbox" checked={hideEmpty} onChange={(e) => setHideEmpty(e.target.checked)} />
          Скрыть баеров без результатов
        </label>
        <div className="ml-auto">
          <StudioAudiencePeriodPicker value={period} onChange={setPeriod} />
        </div>
      </div>

      <div className="rounded-3xl bg-white dark:bg-[#171F2B] dark:border dark:border-white/10 shadow-sm p-2 sm:p-4 min-w-0">
        {isLoading && <p className={`p-4 text-sm ${MUTED}`}>Загрузка...</p>}
        {isError && <p className="p-4 text-sm text-red-600 dark:text-red-400">Не удалось загрузить статистику.</p>}
        {data && data.buyers === null && <p className={`p-4 text-sm ${MUTED}`}>Нет доступа к статистике баеров.</p>}
        {data?.buyers && (
          <div className="overflow-x-auto">
            <table className="w-full text-sm">
              <thead>
                <tr className={`text-xs border-b border-[#DCE1E8] dark:border-white/10 ${MUTED}`}>
                  <Th k="name" left>Баер</Th>
                  <Th k="clients">ПДП</Th>
                  <Th k="dialogues">Диалоги</Th>
                  <th className="px-3 py-2.5 font-medium text-right whitespace-nowrap">ПДП→диалог</th>
                  <Th k="fd">ФД</Th>
                  <Th k="fdRate">ПДП→ФД</Th>
                  <Th k="rd">РД</Th>
                  <Th k="revenue">Касса</Th>
                  <th className="px-3 py-2.5 font-medium text-right whitespace-nowrap">Ср. чек</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-[#DCE1E8] dark:divide-white/10 text-[#131A24] dark:text-[#E9EDF3]">
                {rows.length === 0 && (
                  <tr>
                    <td colSpan={9} className={`px-3 py-6 text-center ${MUTED}`}>
                      За этот период у баеров нет результатов
                    </td>
                  </tr>
                )}
                {rows.map((b, i) => (
                  <Fragment key={b.buyerId}>
                    <tr className="hover:bg-[#F4F6F9] dark:hover:bg-white/[0.03] cursor-pointer" onClick={() => toggle(b.buyerId)}>
                      <td className="px-3 py-2.5">
                        <div className="flex items-center gap-2 min-w-0">
                          {open.has(b.buyerId) ? <ChevronDown className={`w-4 h-4 shrink-0 ${MUTED}`} /> : <ChevronRight className={`w-4 h-4 shrink-0 ${MUTED}`} />}
                          <span className={`w-5 shrink-0 text-xs tabular-nums ${MUTED}`}>{i + 1}</span>
                          <div className="min-w-0">
                            <div className={`truncate font-medium ${b.isDeleted ? 'text-red-600 dark:text-red-400' : ''}`} title={b.isDeleted ? 'Удалённый пользователь' : b.name}>
                              {b.name}
                            </div>
                            <div className={`truncate text-xs ${MUTED}`}>
                              {b.projects.length} {b.projects.length === 1 ? 'проект' : b.projects.length < 5 ? 'проекта' : 'проектов'}
                              {b.role && b.role !== 'BUYER' ? ` · ${ROLE_LABEL[b.role] ?? b.role}` : ''}
                              {b.isDeleted ? ' · удалён' : ''}
                            </div>
                          </div>
                        </div>
                      </td>
                      <Cells row={b} strong />
                    </tr>
                    {open.has(b.buyerId) &&
                      b.projects.map((p) => (
                        <tr key={p.projectId} className="bg-[#F8FAFC] dark:bg-white/[0.02] text-[13px]">
                          <td className={`pl-14 pr-3 py-2 truncate max-w-[16rem] ${MUTED}`}>
                            <a href={`/projects/${p.projectId}`} onClick={(e) => e.stopPropagation()} className="hover:underline">
                              {p.projectName}
                            </a>
                          </td>
                          <Cells row={p} />
                        </tr>
                      ))}
                  </Fragment>
                ))}
                {data.unattributed && (
                  <tr className={`border-t border-dashed border-[#DCE1E8] dark:border-white/10 ${MUTED}`}>
                    <td className="px-3 py-2.5 italic pl-12">Без баера</td>
                    <Cells row={data.unattributed} />
                  </tr>
                )}
                <tr className="border-t-2 border-[#DCE1E8] dark:border-white/10 font-semibold">
                  <td className="px-3 py-2.5 pl-12">Итого по компании</td>
                  <Cells row={total} strong />
                </tr>
              </tbody>
            </table>
          </div>
        )}
      </div>
    </div>
  );
}
