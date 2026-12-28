/**
 * Data-freshness and offline-state derivation.
 *
 * Implements Phase 6 §38 (DATA FRESHNESS) and §39 (OFFLINE OWNER MOBILE):
 * a screen must never present stale or cached numbers as if they were live.
 *
 * Pure functions only — no React, no network, no native modules — so the
 * whole rule set is unit-testable under the plain-node vitest harness.
 */

import { belgradeDay, belgradeParts } from './belgradeTime';

export type FreshnessState = 'live' | 'delayed' | 'offline';

export interface Freshness {
  state: FreshnessState;
  /** Short badge text, e.g. "OFFLINE PODACI". */
  label: string;
  /** Timestamp line, e.g. "Poslednje ažuriranje: 19:42:10". */
  detail: string;
}

/**
 * How old a successful fetch may be before we stop calling it "live".
 * §38 wants "Data delayed / Last sync: ..." rather than a silent stale number.
 */
export const DEFAULT_STALE_AFTER_MS = 5 * 60 * 1000;

/**
 * True when a failure is a transport failure (no HTTP response came back)
 * rather than a server-side rejection.
 *
 * KNOWN LIMITATION (verified, not assumed): connectivity is INFERRED from the
 * shape of the axios error rather than OBSERVED from a native listener — an
 * axios error carries `response` only when the server actually answered.
 * @react-native-community/netinfo is the right tool and remains the intended
 * fix, but it cannot be added in this environment: it is absent from both
 * pnpm-lock.yaml and the pnpm store, and `pnpm add @react-native-community/netinfo
 * --offline` fails with ERR_PNPM_NO_OFFLINE_META. (expo-file-system, by
 * contrast, WAS installable offline and now backs the durable snapshot cache —
 * see ./durableStore.ts.)
 *
 * What this costs: a server that is up but unreachable via a captive portal
 * can answer with an HTTP page, which reads as "online, server error" rather
 * than offline; and we only learn about connectivity when a request is
 * attempted, never proactively. When NetInfo can be installed, feed its
 * observed state in alongside this function rather than replacing it — the
 * error-shape check is still the right signal for "this particular request
 * never reached the server".
 */
export function isOfflineError(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  const err = error as {
    response?: unknown;
    request?: unknown;
    code?: string;
    message?: string;
  };

  // The server answered (4xx/5xx) — that is not an offline condition.
  if (err.response) return false;

  const code = typeof err.code === 'string' ? err.code : '';
  if (['ERR_NETWORK', 'ECONNABORTED', 'ETIMEDOUT', 'ENOTFOUND', 'ECONNREFUSED'].includes(code)) {
    return true;
  }

  // A request was issued but never answered.
  if (err.request) return true;

  return /network|timeout/i.test(typeof err.message === 'string' ? err.message : '');
}

/** "20:14:32" in the location's display locale. */
export function formatClock(timestamp: number | string | Date): string {
  const date =
    typeof timestamp === 'number' || typeof timestamp === 'string'
      ? new Date(timestamp)
      : timestamp;
  const t = belgradeParts(date);
  if (!t) return '--:--:--';
  // Manual, not toLocaleTimeString: Hermes may lack the ICU data for sr-RS.
  const p = (n: number) => String(n).padStart(2, '0');
  return `${p(t.hours)}:${p(t.minutes)}:${p(t.seconds)}`;
}

/** "20:14" — the banner label for cached data. */
export function formatClockShort(timestamp: number): string {
  return formatClock(timestamp).slice(0, 5);
}

/**
 * "14:20" za danas, "20.12. 14:20" za raniji dan, da "Podaci od 14:20" ne
 * zavara kad su podaci stari dane. Sat uređaja pomeren unazad (now manji od
 * timestamp-a) računa se kao "danas": starost se ne prikazuje negativna.
 */
export function formatStamp(timestamp: number, now: number): string {
  const at = new Date(timestamp);
  const cur = new Date(Math.max(now, timestamp));
  const a = belgradeParts(at);
  if (!a) return formatClockShort(timestamp);
  // Same Belgrade calendar day, not the phone's.
  if (belgradeDay(at) === belgradeDay(cur)) return formatClockShort(timestamp);
  const p = (n: number) => String(n).padStart(2, '0');
  return `${p(a.day)}.${p(a.month)}. ${formatClockShort(timestamp)}`;
}

export interface DescribeFreshnessOptions {
  /** Epoch-ms of the last SUCCESSFUL fetch, or null if nothing loaded yet. */
  lastUpdatedAt: number | null;
  now: number;
  /** True when the most recent attempt failed for transport reasons. */
  offline: boolean;
  /** A licence lock (not connectivity) is why nothing fresh arrived. */
  licenceLocked?: boolean;
  staleAfterMs?: number;
}

/**
 * Maps (last success, clock, connectivity) onto the three states §38/§39
 * require. `offline` always wins: cached data must be labelled as cached even
 * if it was fetched two seconds ago.
 */
export function describeFreshness({
  lastUpdatedAt,
  now,
  offline,
  licenceLocked = false,
  staleAfterMs = DEFAULT_STALE_AFTER_MS,
}: DescribeFreshnessOptions): Freshness {
  // A 402 is an answer from the server, so runResource reports offline=false for it; the lock must
  // not depend on the connectivity flag.
  if (licenceLocked && lastUpdatedAt === null) {
    return { state: 'offline', label: 'LICENCA ZAKLJUČANA', detail: 'Nema keširanih podataka' };
  }

  if (offline) {
    if (lastUpdatedAt === null) {
      return { state: 'offline', label: 'OFFLINE PODACI', detail: 'Nema keširanih podataka' };
    }
    return {
      state: 'offline',
      label: `Podaci od ${formatStamp(lastUpdatedAt, now)}`,
      detail: 'Prikazani su poslednji učitani podaci, do sledećeg uspešnog osvežavanja.',
    };
  }

  if (lastUpdatedAt === null) {
    return { state: 'delayed', label: 'Nema podataka', detail: 'Još nije sinhronizovano' };
  }

  // Negated so a NaN timestamp is "delayed", never "live".
  if (!(now - lastUpdatedAt <= staleAfterMs)) {
    return {
      state: 'delayed',
      label: 'Podaci kasne',
      detail: `Poslednja sinhronizacija: ${formatStamp(lastUpdatedAt, now)}`,
    };
  }

  return {
    state: 'live',
    label: 'Ažurno',
    detail: `Ažurirano: ${formatClock(lastUpdatedAt)}`,
  };
}

/** Screen-reader sentence for the freshness badge (icons alone are not enough). */
export function freshnessAccessibilityLabel(freshness: Freshness): string {
  return `Stanje podataka: ${freshness.label}. ${freshness.detail}`;
}
