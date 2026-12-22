import { licenceErrorMessage } from '@/lib/licence';

// Module-level so the non-React api client can read it. Set by a fetched EXPIRED or any 402 from
// the server. An unknown answer (network error, 401/403/5xx) keeps the last known state; it is
// cleared only by a fetched VALID/GRACE/NONE or by a session change/end (utils/sessionAuth.ts).
let locked = false;
const listeners = new Set<() => void>();
export const setLicenceLocked = (v: boolean) => {
  if (locked === v) return;
  locked = v;
  listeners.forEach((l) => l());
};
export const isLicenceLocked = () => locked;
export const subscribeLicenceLock = (l: () => void) => {
  listeners.add(l);
  return () => void listeners.delete(l);
};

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

/** Same error shape as a server 402 subscription_expired, but thrown before any network call. */
export function assertWritable(endpoint: string): void {
  if (!locked || ALWAYS_ALLOWED.has(endpoint)) return;
  notifyLicenceRefused();
  throw Object.assign(new Error(licenceErrorMessage(402, 'subscription_expired')), {
    code: 'subscription_expired',
    status: 402,
  });
}
