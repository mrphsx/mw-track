'use client';

import { useEffect, useState } from 'react';
import { useRouter } from 'next/navigation';
import { format } from 'date-fns';
import { isAxiosError } from 'axios';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { MessagesSquare, Star, Trash2 } from 'lucide-react';
import { api } from '@/lib/api';
import { canUseChats, openClientChat } from '@/lib/chat';
import { useAuthStore } from '@/store/auth.store';
import { Drawer, DrawerContent } from '@/components/ui/drawer';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Separator } from '@/components/ui/separator';
import { ClientAvatar } from '@/components/clients/client-avatar';
import { DIALOGUE_SOURCE_LABEL, formatDuration } from '@/components/clients/clients-table';

interface ClientDetail {
  id: string;
  tgUserId: string | null;
  tgFirstName: string | null;
  tgUsername: string | null;
  tgPhotoUrl: string | null;
  tgIsPremium: boolean | null;
  channelType: string | null;
  country: string | null;
  city: string | null;
  isSubscribed: boolean;
  isBotActive: boolean;
  createdAt: string;
  lastActiveAt: string | null;
  subscribedAt: string | null;
  firstDialogueAt: string | null;
  dialogueMessageCount: number;
  dialogueSource: 'PERSONAL_ACCOUNT' | 'BOT_DIRECT' | 'MANAGER_CONFIRM' | 'CRM_BUTTON' | null;
  fbclid: string | null;
  ttclid: string | null;
  scclid?: string | null;
  utmSource: string | null;
  utmMedium: string | null;
  utmCampaign: string | null;
  utmContent: string | null;
  utmTerm: string | null;
  // Рекламные макросы + пиксель (запрос пользователя 2026-07-24: "нужно показать все данные
  // чтобы баера видели, пикселя, кампании, sources все, с какого лэндинга и так далее") —
  // сырые id + уже резолвленные человеко-читаемые подписи (ClientsService.getClientDetail,
  // buyerId/pixelId — мягкие ссылки без @relation, см. schema.prisma).
  pixelId: string | null;
  pixelLabel: string | null;
  adId: string | null;
  adName: string | null;
  adsetId: string | null;
  adsetName: string | null;
  campaignId: string | null;
  campaignName: string | null;
  placement: string | null;
  siteSourceName: string | null;
  buyerId: string | null;
  buyerName: string | null;
  landingId: string | null;
  landingName: string | null;
  // Ссылка на бота — источник при трафике напрямую в бота (2026-10-23).
  botLinkName: string | null;
  // Реальная invite-ссылка заявки на вступление (запрос пользователя 2026-08-31, "как у
  // конкурентов") — PRIVATE_CHANNEL_REQUEST only, см. Client.tgInviteLink в schema.prisma.
  tgInviteLink: string | null;
  totalSpent: string;
  purchasesCount: number;
  // Operator не видит рекламную атрибуцию (запрос пользователя 2026-07-30) — сервер решает
  // (ClientsService.getClientDetail), не фронт по роли, чтобы не полагаться на клиентскую
  // проверку для чувствительных данных.
  canViewTrafficSource: boolean;
}

interface Purchase {
  id: string;
  amount: string;
  currency: string;
  source: string;
  createdAt: string;
}

interface ClientDetailDrawerProps {
  projectId: string;
  clientId: string | null;
  onClose: () => void;
}

// Полное содержимое карточки клиента — вынесено из ClientDetailDrawer (запрос пользователя
// 2026-07-30, страница пересечения аудиторий: "при открытии записи покажет уже расширенную
// информацию этого клиента в двух каналах уже со всеми данными что есть в карточке клиента из
// списка клиентов, данные вплоть до данных рекламы") — нужно показывать ДВЕ такие карточки рядом
// (по одной на проект), а Drawer — выдвижная панель, для двух одновременно не подходит. Логика
// (запросы/мутации) не изменилась ни на строку, только шапка стала обычным div вместо
// DrawerHeader/DrawerTitle (те завязаны на контекст Drawer/vaul, вне него не гарантированно
// безопасны) — ClientDetailDrawer ниже оборачивает этот же компонент в Drawer для всех
// остальных мест приложения без единого изменения их поведения.
//
// readOnly (запрос пользователя 2026-07-30, тот же день: "внутри пересечения аудиторий убери
// функционал удаления клиента, редактирования, добавления покупок") — прячет форму "+ Добавить
// покупку" и кнопку "Удалить (GDPR)". По умолчанию false — обычный ClientDetailDrawer (страница
// клиентов, страница проекта) сохраняет все действия как раньше, флаг включает только страница
// пересечения аудиторий (сравнение read-only, менять/удалять данные оттуда не должно быть
// поводов — это просмотр, а не форма управления).
export function ClientDetailContent({
  projectId,
  clientId,
  onClose,
  readOnly,
  hideDelete,
  hideChatButton,
}: {
  projectId: string;
  clientId: string;
  onClose: () => void;
  readOnly?: boolean;
  // Встроенный чат (2026-10-23) показывает эту карточку рядом с перепиской — там не нужны ни
  // удаление клиента, ни кнопка «Открыть чат».
  hideDelete?: boolean;
  hideChatButton?: boolean;
}) {
  const queryClient = useQueryClient();
  const router = useRouter();
  const currentUser = useAuthStore((s) => s.user);
  // Страница чатов есть только в Studio — в classic-дереве (old.mw-track.com) кнопку не показываем.
  const [isStudio, setIsStudio] = useState(false);
  useEffect(() => setIsStudio(document.documentElement.classList.contains('studio')), []);
  const [chatError, setChatError] = useState('');
  const [amount, setAmount] = useState('');
  const base = `/projects/${projectId}/clients/${clientId}`;

  const { data: client } = useQuery({
    queryKey: ['client', clientId],
    queryFn: async () => (await api.get<ClientDetail>(base)).data,
  });

  const { data: purchases } = useQuery({
    queryKey: ['client', clientId, 'purchases'],
    queryFn: async () => (await api.get<Purchase[]>(`${base}/purchases`)).data,
  });

  const addPurchase = useMutation({
    mutationFn: () => api.post(`${base}/purchases`, { amount: Number(amount), source: 'manual' }),
    onSuccess: () => {
      setAmount('');
      queryClient.invalidateQueries({ queryKey: ['client', clientId] });
      queryClient.invalidateQueries({ queryKey: ['client', clientId, 'purchases'] });
    },
  });

  const removeClient = useMutation({
    mutationFn: () => api.delete(base),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ['clients'] });
      onClose();
    },
  });

  const openChat = useMutation({
    mutationFn: () => openClientChat(projectId, clientId),
    onSuccess: (conversationId) => router.push(`/chats?c=${conversationId}`),
    onError: (err) => setChatError((isAxiosError(err) && err.response?.data?.error?.message) || 'Не удалось открыть чат'),
  });

  if (!client) return null;

  return (
    <div className="flex flex-col h-full">
      <div className="flex flex-col gap-0.5 p-4 border-b">
        <div className="flex items-center gap-2 font-semibold">
          <ClientAvatar
            projectId={projectId}
            clientId={client.id}
            hasAvatar={!!client.tgPhotoUrl}
            fallbackLetter={client.tgFirstName || client.tgUsername || '?'}
          />
          {client.tgFirstName || client.tgUsername || 'Клиент'}
          {client.tgIsPremium && <Star className="w-4 h-4 text-amber-400 fill-amber-400" />}
        </div>
      </div>

      <div className="flex-1 overflow-y-auto p-5 space-y-5">
        <section className="space-y-1.5">
          <div className="flex items-center gap-2">
            <Badge variant="outline">{client.channelType}</Badge>
            {client.tgUsername && <span className="text-sm text-muted-foreground">@{client.tgUsername}</span>}
          </div>
          {/* user_id — обязательно для Telegram (запрос пользователя 2026-07-30: "если это
              телеграм то обязательно и user_id так как и по нему будут фильтровать") — это
              единственное реально стабильное поле для сопоставления клиента (username/имя
              меняются, tgUserId — никогда), то же поле, по которому строится пересечение
              аудиторий. Копируемый mono-текст, а не просто строка, для удобства вставки в
              поиск. */}
          {client.channelType === 'TELEGRAM' && client.tgUserId && (
            <div className="text-sm text-muted-foreground font-mono select-all">user_id: {client.tgUserId}</div>
          )}
          <div className="text-sm text-muted-foreground">
            {client.country || '—'} {client.city ? `· ${client.city}` : ''}
          </div>
          <div className="text-xs text-muted-foreground">Регистрация: {format(new Date(client.createdAt), 'd MMM yyyy, HH:mm')}</div>
          {client.lastActiveAt && (
            <div className="text-xs text-muted-foreground">Активность: {format(new Date(client.lastActiveAt), 'd MMM yyyy, HH:mm')}</div>
          )}
          {client.firstDialogueAt && (
            <div className="text-xs text-muted-foreground">
              Первый диалог: {format(new Date(client.firstDialogueAt), 'd MMM yyyy, HH:mm')}
              {client.subscribedAt && ` (через ${formatDuration(client.subscribedAt, client.firstDialogueAt)} после подписки)`}
              {client.dialogueSource && ` — ${DIALOGUE_SOURCE_LABEL[client.dialogueSource]}`}
            </div>
          )}
          {!hideChatButton && isStudio && canUseChats(currentUser) && client.channelType === 'TELEGRAM' && client.tgUserId && (
            <div className="pt-1">
              <Button size="sm" variant="outline" disabled={openChat.isPending} onClick={() => openChat.mutate()}>
                <MessagesSquare className="w-4 h-4 mr-1.5" /> Открыть чат
              </Button>
              {chatError && <p className="mt-1 text-xs text-red-500">{chatError}</p>}
            </div>
          )}
          <div>
            {!client.isBotActive ? (
              <Badge variant="destructive">Заблокировал бота</Badge>
            ) : !client.isSubscribed ? (
              <Badge variant="secondary">Отписался</Badge>
            ) : (
              <Badge>Активен</Badge>
            )}
          </div>
        </section>

        {client.canViewTrafficSource && (
          <>
            <Separator />

            <section className="space-y-1.5">
              <h3 className="text-sm font-semibold">Источник трафика</h3>
              <div className="text-sm text-muted-foreground">Баер: {client.buyerName || (client.buyerId ? client.buyerId : 'Без баера')}</div>
              <div className="text-sm text-muted-foreground">Пиксель: {client.pixelLabel || '—'}</div>
              <div className="text-sm text-muted-foreground">Лендинг: {client.landingName || '—'}</div>
              {client.botLinkName && <div className="text-sm text-muted-foreground">Ссылка на бота: {client.botLinkName}</div>}
              <div className="text-sm text-muted-foreground">
                Invite-ссылка:{' '}
                {client.tgInviteLink ? (
                  <a href={client.tgInviteLink} target="_blank" rel="noopener noreferrer" className="text-primary underline break-all">
                    {client.tgInviteLink}
                  </a>
                ) : (
                  '—'
                )}
              </div>
              <div className="text-sm text-muted-foreground">Кампания: {client.campaignName || client.campaignId || '—'}</div>
              <div className="text-sm text-muted-foreground">Объявление: {client.adName || client.adId || '—'}</div>
              <div className="text-sm text-muted-foreground">Группа объявлений: {client.adsetName || client.adsetId || '—'}</div>
              <div className="text-sm text-muted-foreground">Площадка: {client.placement || '—'}</div>
              <div className="text-sm text-muted-foreground">Источник показа: {client.siteSourceName || '—'}</div>
              <div className="text-sm text-muted-foreground">UTM Source: {client.utmSource || '—'}</div>
              <div className="text-sm text-muted-foreground">UTM Medium: {client.utmMedium || '—'}</div>
              <div className="text-sm text-muted-foreground">UTM Campaign: {client.utmCampaign || '—'}</div>
              <div className="text-sm text-muted-foreground">UTM Content: {client.utmContent || '—'}</div>
              <div className="text-sm text-muted-foreground">UTM Term: {client.utmTerm || '—'}</div>
              {client.fbclid && <div className="text-sm text-muted-foreground">fbclid: {client.fbclid.slice(0, 24)}...</div>}
              {client.ttclid && <div className="text-sm text-muted-foreground">ttclid: {client.ttclid.slice(0, 24)}...</div>}
              {client.scclid && <div className="text-sm text-muted-foreground">ScCid (Snapchat): {client.scclid.slice(0, 24)}...</div>}
            </section>
          </>
        )}

        <Separator />

        <section className="space-y-2">
          <h3 className="text-sm font-semibold">Финансы</h3>
          <div className="text-sm text-muted-foreground">Всего потрачено: ${Number(client.totalSpent).toFixed(2)}</div>
          <div className="text-sm text-muted-foreground">Покупок: {client.purchasesCount}</div>
          {!readOnly && (
            <div className="flex gap-2">
              <Input type="number" placeholder="Сумма $" value={amount} onChange={(e) => setAmount(e.target.value)} className="w-32" />
              <Button size="sm" disabled={!amount || addPurchase.isPending} onClick={() => addPurchase.mutate()}>
                + Добавить покупку
              </Button>
            </div>
          )}
        </section>

        <Separator />

        <section className="space-y-2">
          <h3 className="text-sm font-semibold">История покупок</h3>
          {purchases?.length === 0 && <p className="text-sm text-muted-foreground">Покупок нет.</p>}
          {purchases?.map((p) => (
            <div key={p.id} className="flex items-center justify-between text-sm">
              <span>{format(new Date(p.createdAt), 'd MMM yyyy, HH:mm')}</span>
              <span className="text-muted-foreground">{p.source}</span>
              <span className="font-medium">
                {Number(p.amount).toFixed(2)} {p.currency}
              </span>
            </div>
          ))}
        </section>
      </div>

      {!readOnly && !hideDelete && (
        <div className="border-t p-4">
          <Button
            variant="destructive"
            size="sm"
            className="w-full"
            onClick={() => {
              if (confirm('Удалить клиента и его персональные данные (GDPR)?')) removeClient.mutate();
            }}
          >
            <Trash2 className="w-4 h-4 mr-1.5" /> Удалить (GDPR)
          </Button>
        </div>
      )}
    </div>
  );
}

export function ClientDetailDrawer({ projectId, clientId, onClose }: ClientDetailDrawerProps) {
  return (
    <Drawer open={!!clientId} onOpenChange={(open) => !open && onClose()} direction="right">
      <DrawerContent>{clientId && <ClientDetailContent projectId={projectId} clientId={clientId} onClose={onClose} />}</DrawerContent>
    </Drawer>
  );
}
