'use client';

import { useEffect, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { isAxiosError } from 'axios';
import { Loader2 } from 'lucide-react';
import { api } from '@/lib/api';
import { Button } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/checkbox';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { Label } from '@/components/ui/label';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';

// «Обучение пикселя» (запрос пользователя 2026-12-01, по образцу kosher-track): в пиксель
// досылаются уже случившиеся события реальных людей выбранного проекта. Сервер:
// PixelTrainingService (apps/api/src/modules/pixels/pixel-training.service.ts).

type Kind = 'Subscribe' | 'Contact' | 'Purchase' | 'RepeatPurchase';
type Period = 7 | 14 | 28;

interface TrainingStatus {
  status: 'running' | 'done' | 'failed';
  total: number;
  sent: number;
  failed: number;
  startedAt: string;
  finishedAt?: string;
  error?: string;
  lastError?: string;
}

interface TrainingOptions {
  pixelProjectId: string;
  sources: { projectId: string; name: string; counts: Record<Kind, number>; total: number }[];
  cooldownSeconds: number;
  status: TrainingStatus | null;
}

const KINDS: { kind: Kind; title: string; hint: string }[] = [
  { kind: 'Subscribe', title: 'Subscribe', hint: 'подписки' },
  { kind: 'Contact', title: 'Contact', hint: 'диалоги' },
  { kind: 'Purchase', title: 'Purchase', hint: 'первый депозит' },
  { kind: 'RepeatPurchase', title: 'RepeatPurchase', hint: 'повторный депозит, уйдёт как Purchase' },
];

const PERIODS: Period[] = [7, 14, 28];

function errorMessage(err: unknown, fallback: string): string {
  return (isAxiosError(err) && err.response?.data?.error?.message) || fallback;
}

export function PixelTrainingDialog({
  pixelId,
  pixelName,
  open,
  onOpenChange,
}: {
  pixelId: string;
  pixelName: string;
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  const queryClient = useQueryClient();
  const [period, setPeriod] = useState<Period>(28);
  const [sourceId, setSourceId] = useState<string>('');
  const [kinds, setKinds] = useState<Kind[]>(['Purchase', 'RepeatPurchase']);
  const [error, setError] = useState('');

  const options = useQuery({
    queryKey: ['pixel-training-options', pixelId, period],
    queryFn: async () => (await api.get<TrainingOptions>(`/pixels/${pixelId}/training/options`, { params: { periodDays: period } })).data,
    enabled: open,
    staleTime: 0,
    gcTime: 0,
  });

  // По умолчанию — проект самого пикселя, если он среди источников.
  useEffect(() => {
    if (!options.data || sourceId) return;
    const own = options.data.sources.find((s) => s.projectId === options.data.pixelProjectId);
    setSourceId(own?.projectId ?? options.data.sources[0]?.projectId ?? '');
  }, [options.data, sourceId]);

  useEffect(() => {
    if (!open) {
      setError('');
    }
  }, [open]);

  const status = useQuery({
    queryKey: ['pixel-training-status', pixelId],
    queryFn: async () => (await api.get<TrainingStatus | null>(`/pixels/${pixelId}/training`)).data,
    enabled: open,
    refetchInterval: (q) => (q.state.data?.status === 'running' ? 2000 : false),
  });

  const start = useMutation({
    mutationFn: async () =>
      (await api.post<TrainingStatus>(`/pixels/${pixelId}/training`, { sourceProjectId: sourceId, kinds, periodDays: period })).data,
    onSuccess: (data) => {
      setError('');
      queryClient.setQueryData(['pixel-training-status', pixelId], data);
      queryClient.invalidateQueries({ queryKey: ['pixel-training-options', pixelId] });
    },
    onError: (err) => setError(errorMessage(err, 'Не удалось запустить обучение')),
  });

  const source = options.data?.sources.find((s) => s.projectId === sourceId);
  const selectedCount = source ? kinds.reduce((sum, k) => sum + source.counts[k], 0) : 0;
  const current = status.data;
  const running = current?.status === 'running';
  const cooldownMin = options.data?.cooldownSeconds ? Math.ceil(options.data.cooldownSeconds / 60) : 0;

  const toggleKind = (kind: Kind, checked: boolean) =>
    setKinds((prev) => (checked ? Array.from(new Set([...prev, kind])) : prev.filter((k) => k !== kind)));

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-w-lg max-h-[90vh] overflow-y-auto">
        <div className="min-w-0 space-y-4">
          <DialogHeader>
            <DialogTitle>Обучение пикселя</DialogTitle>
            <DialogDescription>
              Отправит в пиксель «{pixelName}» прошлые события реальных людей, чтобы Facebook быстрее нашёл целевую аудиторию.
            </DialogDescription>
          </DialogHeader>

          <div className="space-y-1.5">
            <Label>Откуда брать данные</Label>
            <Select value={sourceId} onValueChange={(v) => v && setSourceId(v)}>
              <SelectTrigger className="w-full">
                <SelectValue>
                  {(v: string) => {
                    const s = options.data?.sources.find((x) => x.projectId === v);
                    return s ? `${s.name} (${s.total} событий)` : options.isLoading ? 'Загружаем проекты…' : 'Выберите проект';
                  }}
                </SelectValue>
              </SelectTrigger>
              <SelectContent className="w-auto min-w-(--anchor-width)">
                {options.data?.sources.map((s) => (
                  <SelectItem key={s.projectId} value={s.projectId}>
                    {s.name} ({s.total} событий)
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>

          <div className="space-y-1.5">
            <Label>События для отправки</Label>
            <div className="space-y-2">
              {KINDS.map(({ kind, title, hint }) => (
                <label key={kind} className="flex items-center gap-3 rounded-md border px-3 py-2.5 cursor-pointer hover:bg-muted/50">
                  <Checkbox checked={kinds.includes(kind)} onCheckedChange={(c) => toggleKind(kind, !!c)} />
                  <span className="text-sm min-w-0">
                    <span className="font-medium">{title}</span>
                    <span className="text-muted-foreground"> — {hint} ({source ? source.counts[kind] : '…'})</span>
                  </span>
                </label>
              ))}
            </div>
          </div>

          <div className="space-y-1.5">
            <Label>Период</Label>
            <div className="grid grid-cols-3 gap-2">
              {PERIODS.map((p) => (
                <button
                  key={p}
                  type="button"
                  onClick={() => setPeriod(p)}
                  className={`rounded-md border py-2 text-sm font-medium transition-colors ${
                    period === p ? 'border-primary bg-primary/10 text-primary' : 'hover:bg-muted/50'
                  }`}
                >
                  {p} дней
                </button>
              ))}
            </div>
            {period > 7 && (
              <p className="text-xs text-muted-foreground">
                События старше 7 дней Facebook не принимает с настоящим временем — они уйдут со временем отправки.
              </p>
            )}
          </div>

          <div className="rounded-md border border-amber-300/60 bg-amber-50 px-3 py-2 text-sm text-amber-900 dark:border-amber-400/30 dark:bg-amber-400/10 dark:text-amber-200">
            Запускать не чаще раза в час на один пиксель. Лучше всего — для новых пикселей, которые ещё не крутились в рекламе.
            Одно событие отправляется в пиксель только один раз.
          </div>

          {current && (
            <div className="rounded-md border px-3 py-2 text-sm space-y-1">
              <div className="flex items-center gap-2 font-medium">
                {running && <Loader2 className="w-4 h-4 animate-spin" />}
                {running ? 'Идёт обучение' : current.status === 'done' ? 'Обучение завершено' : 'Обучение остановилось'}
              </div>
              <div className="text-muted-foreground">
                Отправлено {current.sent} из {current.total}
                {current.failed > 0 && `, ошибок: ${current.failed}`}
              </div>
              {(current.error || (current.failed > 0 && current.lastError)) && (
                <div className="text-xs text-red-600 dark:text-red-400 break-words">{current.error || current.lastError}</div>
              )}
            </div>
          )}

          {error && <p className="text-sm text-red-600 dark:text-red-400 break-words">{error}</p>}

          <DialogFooter>
            <Button variant="outline" onClick={() => onOpenChange(false)}>
              Закрыть
            </Button>
            <Button
              onClick={() => start.mutate()}
              disabled={!sourceId || kinds.length === 0 || selectedCount === 0 || running || start.isPending || cooldownMin > 0}
            >
              {start.isPending ? 'Запускаем…' : cooldownMin > 0 && !running ? `Можно через ${cooldownMin} мин` : `Начать обучение (${selectedCount})`}
            </Button>
          </DialogFooter>
        </div>
      </DialogContent>
    </Dialog>
  );
}
