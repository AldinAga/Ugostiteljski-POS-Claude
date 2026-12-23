import { useEffect, useState } from 'react';
import { apiClient } from '@/api/client';
import { useLicenceLockStore } from '@/stores/licenceLock';

/** "5. 1. 2027." in the till's language; empty when the date is missing or not a date. */
function formatGraceDate(iso: unknown): string {
  if (typeof iso !== 'string') return '';
  const d = new Date(iso);
  return Number.isNaN(d.getTime())
    ? ''
    : d.toLocaleDateString('sr-Latn-RS', { timeZone: 'Europe/Belgrade' });
}

/**
 * Warns while the paid period is over but the grace window still keeps the till working (GET
 * /licence/status says GRACE). Everything works in that state, so this is a heads-up and not a
 * lock: the cashier learns that the owner has to renew before the date shown. Read once on
 * mount; any failure or other state shows nothing (unknown is not a warning).
 */
export function LicenceGraceNotice() {
  const [until, setUntil] = useState<string | null>(null);
  // A refusal under way (gateway 423) outranks a GRACE read from the cloud: never both messages.
  const lock = useLicenceLockStore((s) => s.lock);

  useEffect(() => {
    let cancelled = false;
    apiClient
      .get<{ state?: string; graceUntil?: string | null }>('/licence/status')
      .then((status) => {
        if (cancelled || status?.state !== 'GRACE') return;
        setUntil(formatGraceDate(status.graceUntil));
      })
      .catch(() => {
        // Offline or refused: no warning is better than a wrong one.
      });
    return () => {
      cancelled = true;
    };
  }, []);

  if (until === null || lock) return null;
  return (
    <div className="banner banner--warning" role="status" data-testid="licence-grace-notice">
      {until
        ? `Licenca je istekla, ali kasa radi do ${until}. Obratite se menadžeru da je obnovi.`
        : 'Licenca je istekla, ali kasa još radi. Obratite se menadžeru da je obnovi.'}
    </div>
  );
}
