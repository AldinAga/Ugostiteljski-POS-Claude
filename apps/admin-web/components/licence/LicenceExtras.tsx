import { formatRefreshedAt, renewalMessage } from '@/lib/licenceScreen';
import type { LicenceStatus } from '@/types/licence';

/** Renewal message and when this browser last loaded the licence data (not a server-side check). */
export function LicenceExtras({
  status,
  refreshedAtMs,
}: {
  status: LicenceStatus;
  refreshedAtMs: number;
}) {
  const renewal = renewalMessage(status, new Date());
  const refreshed = formatRefreshedAt(refreshedAtMs);
  return (
    <div className="space-y-2">
      {renewal && <p className="text-sm font-medium text-gray-900 dark:text-gray-100">{renewal}</p>}
      <p className="text-sm text-gray-700 dark:text-gray-300" data-testid="licence-refreshed-at">
        Podaci osveženi: {refreshed ?? 'još nisu učitani'}
      </p>
    </div>
  );
}
