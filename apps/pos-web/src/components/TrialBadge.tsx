import { useEffect, useState } from 'react';
import { apiClient } from '@/api/client';
import { useAuthStore, usePairingStore } from '@/stores';
import { useLicenceLockStore } from '@/stores/licenceLock';

/** The trial end moves by days, so a slow refresh is enough. */
const REFRESH_MS = 10 * 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;

/** "1 dan", "2 dana", "21 dan", "11 dana": Serbian counts by the last digits. */
export function daysLabel(n: number): string {
  return n % 10 === 1 && n % 100 !== 11 ? `${n} dan` : `${n} dana`;
}

/**
 * Says on every screen that this restaurant runs on a trial licence and how long it lasts:
 * "Probna verzija, ističe za N dana". The cloud's GET /licence/status carries `trial` and the end
 * date (`currentPeriodEnd`); the text is built here, never taken from the response. Offline, a
 * failure or an unusable date shows nothing: unknown is not a claim. A lock in progress outranks
 * it (the lock banner says the rest), and the paid-licence 7-day warning is a separate banner.
 */
export function TrialBadge() {
  const isPaired = usePairingStore((s) => s.isPaired);
  const isAuthenticated = useAuthStore((s) => s.isAuthenticated);
  const lock = useLicenceLockStore((s) => s.lock);
  const [endsAt, setEndsAt] = useState<number | null>(null);

  useEffect(() => {
    if (!isPaired || !isAuthenticated) {
      // A till that signs out or is paired to another restaurant must not keep the last number.
      setEndsAt(null);
      return;
    }
    let cancelled = false;
    const read = () => {
      apiClient
        .get<{ trial?: unknown; currentPeriodEnd?: unknown }>('/licence/status')
        .then((status) => {
          if (cancelled) return;
          const end =
            status?.trial === true && typeof status.currentPeriodEnd === 'string'
              ? Date.parse(status.currentPeriodEnd)
              : NaN;
          setEndsAt(Number.isNaN(end) ? null : end);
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

  if (endsAt === null || lock) return null;
  // Whole days left, rounded up: the last day still says "1 dan". Past the end the cloud has
  // already stopped reporting a trial, so a stale value shows nothing rather than "0 dana".
  const days = Math.ceil((endsAt - Date.now()) / DAY_MS);
  if (days < 1) return null;
  return (
    <div className="banner banner--info" role="status" data-testid="trial-badge">
      Probna verzija, ističe za {daysLabel(days)}.
    </div>
  );
}
