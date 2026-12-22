import { licenceErrorMessage } from '@/lib/licence';

// Module-level so the non-React api client can read it. Only a fetched EXPIRED sets it. It is
// cleared by a fetched non-EXPIRED state, by a failed status fetch (unknown is not expired; the
// server still answers 402) and by every session change/end (see utils/sessionAuth.ts).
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

// Set by useLicenceStatus: a refused write means our status may be stale, so refetch it.
let onRefused: (() => void) | null = null;
export const setLicenceRefusedHandler = (h: (() => void) | null) => {
  onRefused = h;
};
export const notifyLicenceRefused = () => onRefused?.();

/** Same error shape as a server 402 subscription_expired, but thrown before any network call. */
export function assertWritable(endpoint: string): void {
  // Login, activation and logout must keep working with an expired licence.
  if (!locked || endpoint.startsWith('/auth/')) return;
  notifyLicenceRefused();
  throw Object.assign(new Error(licenceErrorMessage(402, 'subscription_expired')), {
    code: 'subscription_expired',
    status: 402,
  });
}
