import { useCallback, useEffect, useState } from 'react';
import { apiClient } from '@/api/client';
import { extractErrorMessage } from '@/utils/errors';
import { licenceLockOf } from '@/utils/licenceLock';

/** One row of GET /payments/cash-sessions (PaymentController.paginate envelope). */
interface CashSessionRow {
  id: string;
  locationId?: string;
  status: string;
}

export type CashSessionState =
  | { status: 'loading' }
  /** `cached`: the live lookup failed and this is the last id this terminal saw open. */
  | { status: 'open'; id: string; source: 'live' | 'cached' }
  /** The cloud answered and the location has no open shift: cash is blocked, a shift may be opened. */
  | { status: 'none' }
  /**
   * The lookup failed and nothing is cached: cash is blocked (ruling R1), but whether a shift is
   * open is NOT known — a manager may well have opened one. Offering "Otvori smenu" here is how a
   * second shift got opened next to the real one, so this state only offers a re-check.
   */
  | { status: 'unknown'; reason: string };

/** Cash is refused in both states without a known open shift. */
export function isCashBlocked(state: CashSessionState): boolean {
  return state.status === 'none' || state.status === 'unknown';
}

function lookupFailureReason(error: unknown): string {
  // A locked licence refuses the shift lookup. Current cloud-api lets a suspended or expired
  // licence read this route (so a 402 here means no licence at all, or an older server), and the
  // generic lock text promises that an open bill can be paid, which this answer cannot back.
  // Say only what is known: the shift could not be checked because of the licence.
  if (licenceLockOf(error)) {
    return 'Smena se ne može proveriti jer licenca nije aktivna. Obratite se menadžeru, pa pritisnite „Proveri ponovo”.';
  }
  const status = (error as { response?: { status?: number } } | null)?.response?.status;
  if (status === 403) {
    return 'Nemate dozvolu da proverite smenu. Pozovite menadžera ili pritisnite „Proveri ponovo”.';
  }
  return `Provera smene nije uspela: ${extractErrorMessage(error, 'nepoznata greška')}`;
}

/**
 * Last open shift id this terminal read per location, for the life of the page.
 *
 * Ruling R1: when the lookup fails (offline, or a waiter whose role lacks `payments.view`) the
 * last known id is reused so cash keeps working. In memory only, on purpose — the same reasoning
 * as fiscal.ts's lastKnownModes: a persisted id could outlive the shift closing and would be a
 * value anyone with local storage access could plant. The cost: a till whose page was reloaded
 * while the cloud is unreachable blocks cash until the lookup succeeds once.
 */
const lastKnownOpenSession = new Map<string, string>();

/** Test-only escape hatch, mirroring __resetComplianceModeCacheForTests in services/fiscal.ts. */
export function __resetCashSessionCacheForTests(): void {
  lastKnownOpenSession.clear();
}

export async function resolveOpenCashSession(locationId: string): Promise<CashSessionState> {
  try {
    const res = await apiClient.get<{ items?: CashSessionRow[] }>('/payments/cash-sessions', {
      params: { locationId, status: 'open', pageSize: 50 },
    });
    const open = (res.items ?? []).find((s) => s.status === 'open');
    if (!open) {
      // An authoritative "none open" also forgets the cached id: the shift was closed.
      lastKnownOpenSession.delete(locationId);
      return { status: 'none' };
    }
    lastKnownOpenSession.set(locationId, open.id);
    return { status: 'open', id: open.id, source: 'live' };
  } catch (err) {
    const cached = lastKnownOpenSession.get(locationId);
    return cached
      ? { status: 'open', id: cached, source: 'cached' }
      : { status: 'unknown', reason: lookupFailureReason(err) };
  }
}

/** The location's open cash shift, with a manual re-check for the blocked state. */
export function useOpenCashSession(locationId: string | null): {
  session: CashSessionState;
  retry(): void;
  /**
   * Takes a shift this till just opened, by the id the cloud returned. Not a re-run of the
   * lookup: a cashier may hold `cash_shifts.open` without `payments.view`, and for them the
   * lookup would 403 and block cash again right after the shift was opened.
   */
  adopt(sessionId: string): void;
} {
  const [session, setSession] = useState<CashSessionState>({ status: 'loading' });
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    if (!locationId) return;
    let cancelled = false;
    setSession({ status: 'loading' });
    void resolveOpenCashSession(locationId).then((next) => {
      if (!cancelled) setSession(next);
    });
    return () => {
      cancelled = true;
    };
  }, [locationId, attempt]);

  const retry = useCallback(() => setAttempt((n) => n + 1), []);
  const adopt = useCallback(
    (sessionId: string) => {
      if (!locationId) return;
      lastKnownOpenSession.set(locationId, sessionId);
      setSession({ status: 'open', id: sessionId, source: 'live' });
    },
    [locationId]
  );
  return { session, retry, adopt };
}
