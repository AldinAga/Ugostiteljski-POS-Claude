import { formatCheckedAt, renewalMessage } from '@/lib/licenceScreen';
import type { LicenceStatus } from '@/types/licence';

/** Renewal message and the time of the last successful GET /licence/status. */
export function LicenceExtras({
  status,
  checkedAtMs,
}: {
  status: LicenceStatus;
  checkedAtMs: number;
}) {
  const renewal = renewalMessage(status, new Date());
  const checked = formatCheckedAt(checkedAtMs);
  return (
    <div className="space-y-2">
      {renewal && <p className="text-sm font-medium text-gray-900 dark:text-gray-100">{renewal}</p>}
      <p className="text-sm text-gray-700 dark:text-gray-300" data-testid="licence-last-check">
        Poslednja provera: {checked ?? 'još nije izvršena'}
      </p>
    </div>
  );
}
