import { useEffect, useState } from 'react';
import { gatewayClient } from '@/api/gatewayClient';
import { useAuthStore, usePairingStore } from '@/stores';
import { useLicenceLockStore } from '@/stores/licenceLock';

/** How often the till asks the gateway again; the warning starts days before the date. */
const REFRESH_MS = 10 * 60 * 1000;

/** "5. 1. 2027." in the till's language; empty when the date is missing or not a date. */
function formatDate(iso: unknown): string {
  if (typeof iso !== 'string') return '';
  const d = new Date(iso);
  return Number.isNaN(d.getTime())
    ? ''
    : d.toLocaleDateString('sr-Latn-RS', { timeZone: 'Europe/Belgrade' });
}

/**
 * Heads-up that the licence ends soon. The gateway (GET /api/hard-lock/status) sets `warning`
 * only while the licence is valid and ends within its warning window, so everything works and
 * this is not a lock. The text is built here from `expiresAt`, never taken from the response.
 * Any failure, an unpaired till or a missing `warning` shows nothing: unknown is not a warning.
 * A refusal under way (gateway 423, cloud 402) outranks it; the lock banner says the rest.
 */
export function LicenceExpiryBanner() {
  const isPaired = usePairingStore((s) => s.isPaired);
  const isAuthenticated = useAuthStore((s) => s.isAuthenticated);
  const lock = useLicenceLockStore((s) => s.lock);
  const [until, setUntil] = useState<string | null>(null);

  useEffect(() => {
    // The gateway refuses an unpaired till with 401 and the client then sends it to pairing:
    // ask only once the till is paired and a cashier is signed in.
    if (!isPaired || !isAuthenticated) return;
    let cancelled = false;
    const read = () => {
      gatewayClient
        .get<{ warning?: unknown; expiresAt?: unknown }>('/api/hard-lock/status')
        .then((status) => {
          if (cancelled) return;
          setUntil(
            status && typeof status.warning === 'string' ? formatDate(status.expiresAt) : null
          );
        })
        .catch(() => {
          // Offline or refused: keep what was shown, say nothing new.
        });
    };
    read();
    const timer = setInterval(read, REFRESH_MS);
    return () => {
      cancelled = true;
      clearInterval(timer);
    };
  }, [isPaired, isAuthenticated]);

  if (until === null || lock) return null;
  return (
    <div className="banner banner--warning" role="status" data-testid="licence-expiry-banner">
      {until
        ? `Licenca ističe ${until} Obratite se menadžeru da je obnovi.`
        : 'Licenca uskoro ističe. Obratite se menadžeru da je obnovi.'}
    </div>
  );
}
