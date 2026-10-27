import { useCallback, useEffect, useState } from 'react';
import { apiClient } from '@/api/client';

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
  /** No open shift, or none known after a failed lookup: cash is blocked (ruling R1). */
  | { status: 'blocked' };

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
      return { status: 'blocked' };
    }
    lastKnownOpenSession.set(locationId, open.id);
    return { status: 'open', id: open.id, source: 'live' };
  } catch {
    const cached = lastKnownOpenSession.get(locationId);
    return cached ? { status: 'open', id: cached, source: 'cached' } : { status: 'blocked' };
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
