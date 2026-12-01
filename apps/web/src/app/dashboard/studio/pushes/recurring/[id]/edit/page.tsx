'use client';

import { useParams } from 'next/navigation';
import { StudioPushComposer } from '../../../../push-composer';

// Редактирование регулярной рассылки (2026-11-29): контент, фильтр, проекты и расписание серии.
export default function StudioEditRecurringPushPage() {
  const { id } = useParams<{ id: string }>();
  return <StudioPushComposer initialProjectIds={[]} recurrenceId={id} />;
}
