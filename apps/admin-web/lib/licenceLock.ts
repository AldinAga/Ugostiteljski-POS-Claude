import { licenceErrorMessage } from '@/lib/licence';

/**
 * none   : nothing known against the licence.
 * writes : a real expiry (or no entitlement): changes are refused, reading still works.
 * full   : blocked (suspended/revoked/cancelled/unknown, or a 402 code we do not know): no reading either.
 */
export type LockLevel = 'none' | 'writes' | 'full';
const RANK: Record<LockLevel, number> = { none: 0, writes: 1, full: 2 };

// Module-level so the non-React api client can read it. Set by a fetched EXPIRED or any 402 from
// the server. An unknown answer (network error, 401/403/5xx) keeps the last known state; it is
// cleared only by a fetched VALID/GRACE/NONE or by a session change/end (utils/sessionAuth.ts).
let level: LockLevel = 'none';
/** Why the lock is on, in the 402 vocabulary; only meaningful while level is not 'none'. */
export type LockInfo = { code?: string; reason?: string };
let info: LockInfo = {};
const listeners = new Set<() => void>();
const fullBlockHandlers = new Set<() => void>();
export function addFullBlockHandler(h: () => void): () => void {
  const own = () => h();
  fullBlockHandlers.add(own);
  return () => void fullBlockHandlers.delete(own);
}
export const setLicenceLockLevel = (next: LockLevel, why?: LockInfo) => {
  info = next === 'none' ? {} : (why ?? (level === next ? info : {}));
  if (level === next) return;
  const enteringFull = next === 'full';
  level = next;
  // Under a full block no earlier answer may stay on screen or in the query cache.
  if (enteringFull) fullBlockHandlers.forEach((h) => h());
  listeners.forEach((l) => l());
};
/** A 402 can only make the lock stricter; only a fetched status or a session end relaxes it. */
export const escalateLicenceLock = (next: LockLevel, why?: LockInfo) => {
  if (RANK[next] > RANK[level]) setLicenceLockLevel(next, why);
  // Same level: a 402 that names a different code, or a reason, replaces what we knew, so a later
  // no_entitlement never keeps the old "cancelled" sentence. One with no code says nothing new.
  else if (next !== 'none' && next === level && why?.code && (why.code !== info.code || why.reason))
    info = why;
};
export const setLicenceLocked = (v: boolean) => setLicenceLockLevel(v ? 'writes' : 'none');
export const getLicenceLockLevel = () => level;
export const getLicenceLockInfo = () => info;
export const isLicenceLocked = () => level !== 'none';
export const isLicenceReadBlocked = () => level === 'full';
export const subscribeLicenceLock = (l: () => void) => {
  listeners.add(l);
  return () => void listeners.delete(l);
};

/** The lock a 402 body asks for. Only a genuine expiry leaves reading open; everything else blocks fully. */
export const lockLevelForCode = (code: unknown): LockLevel =>
  code === 'subscription_expired' ? 'writes' : 'full';

/** The lock a fetched GET /licence/status asks for; same rule as lockLevelForCode. */
export const lockLevelForStatus = (s: { state: string; reason?: string | null }): LockLevel =>
  s.state === 'VALID' || s.state === 'GRACE'
    ? 'none'
    : s.state === 'EXPIRED' && s.reason === 'expired'
      ? 'writes'
      : 'full';

/** Code and reason a fetched status stands for, so a refusal before the network reads like the server's. */
export const lockInfoForStatus = (s: { state: string; reason?: string | null }): LockInfo =>
  s.state === 'NONE'
    ? { code: 'no_entitlement' }
    : s.state === 'EXPIRED'
      ? {
          code: s.reason === 'expired' ? 'subscription_expired' : 'licence_blocked',
          reason: s.reason ?? undefined,
        }
      : {};

// Registered by useLicenceStatus (one per mounted instance): a refused write means our status may
// be stale, so refetch it.
const refusedHandlers = new Set<() => void>();
export function addLicenceRefusedHandler(h: () => void): () => void {
  const own = () => h(); // own wrapper, so two registrations of the same fn stay independent
  refusedHandlers.add(own);
  return () => void refusedHandlers.delete(own);
}
export const notifyLicenceRefused = () => refusedHandlers.forEach((h) => h());

// Login, activation and logout must keep working with an expired licence.
const ALWAYS_ALLOWED = new Set(['/auth/login', '/auth/owner-activation', '/auth/logout']);

const lockCode = () => info.code ?? (level === 'full' ? 'licence_blocked' : 'subscription_expired');

/** Why changes are refused right now, in the sentence a refused write would carry; null when open. */
export const licenceRefusalText = (): string | null =>
  level === 'none' ? null : (licenceErrorMessage(402, lockCode(), info.reason) ?? null);

/** Same error shape as a server 402, but thrown before any network call. */
export function assertWritable(endpoint: string): void {
  if (level === 'none' || ALWAYS_ALLOWED.has(endpoint)) return;
  notifyLicenceRefused();
  const code = lockCode();
  const reason = info.reason;
  throw Object.assign(new Error(licenceErrorMessage(402, code, reason)), {
    code,
    reason,
    status: 402,
  });
}
