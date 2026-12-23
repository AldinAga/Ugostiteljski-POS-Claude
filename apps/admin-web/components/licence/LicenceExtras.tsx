import { CheckCircle2, XCircle } from 'lucide-react';
import { capabilitiesFor } from '@/lib/licenceCapabilities';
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
    <div className="space-y-4">
      <div className="space-y-2">
        {renewal && (
          <p className="text-sm font-medium text-gray-900 dark:text-gray-100">{renewal}</p>
        )}
        <p className="text-sm text-gray-700 dark:text-gray-300" data-testid="licence-refreshed-at">
          Podaci osveženi: {refreshed ?? 'još nisu učitani'}
        </p>
      </div>
      <LicenceCapabilities status={status} />
    </div>
  );
}

export function LicenceCapabilities({ status }: { status: LicenceStatus }) {
  return (
    <section
      aria-labelledby="licence-capabilities-title"
      className="rounded-xl border border-gray-200 p-4 dark:border-gray-700"
      data-testid="licence-capabilities"
    >
      <h2
        id="licence-capabilities-title"
        className="text-base font-semibold text-gray-900 dark:text-gray-100"
      >
        Šta radi, a šta ne
      </h2>
      <ul role="list" className="mt-3 space-y-2">
        {capabilitiesFor(status).map((c) => {
          const Icon = c.works ? CheckCircle2 : XCircle;
          return (
            <li
              key={c.text}
              className="flex min-h-11 items-start gap-3 text-sm text-gray-900 dark:text-gray-100"
            >
              <Icon
                aria-hidden="true"
                className={`mt-0.5 h-5 w-5 shrink-0 ${c.works ? 'text-green-700 dark:text-green-400' : 'text-red-700 dark:text-red-400'}`}
              />
              <span>
                <span className="font-semibold">{c.works ? 'Radi: ' : 'Ne radi: '}</span>
                {c.text}
              </span>
            </li>
          );
        })}
      </ul>
    </section>
  );
}
