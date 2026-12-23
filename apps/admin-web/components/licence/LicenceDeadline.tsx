import { Clock } from 'lucide-react';
import { TONE_CLASS } from '@/lib/licence';
import { deadlineFor } from '@/lib/licenceDeadline';
import type { LicenceStatus } from '@/types/licence';

/** Large "valid until / days left" block at the top of the licence card (static, not a live region). */
export function LicenceDeadline({ status, now }: { status: LicenceStatus; now: Date }) {
  const d = deadlineFor(status, now);
  if (!d) return null;
  const tone =
    d.tone === 'neutral'
      ? 'bg-gray-100 text-gray-900 dark:bg-gray-800 dark:text-gray-100'
      : TONE_CLASS[d.tone];
  return (
    <div className={`rounded-md p-4 ${tone}`} data-testid="licence-deadline">
      <p className="flex items-center gap-2 text-lg font-bold">
        <Clock className="h-6 w-6 shrink-0" aria-hidden="true" />
        <span>
          {d.label}
          <strong>{d.date}</strong>
          {d.countdown && ` · ${d.countdown}`}
        </span>
      </p>
      {d.after && <p className="mt-2 text-sm font-medium">{d.after}</p>}
    </div>
  );
}
