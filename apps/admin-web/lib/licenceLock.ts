import { licenceErrorMessage } from '@/lib/licence';

// Module-level so the non-React api client can read it. Only a fetched EXPIRED sets it;
// errors and loading never touch it (unknown is not expired).
let locked = false;
export const setLicenceLocked = (v: boolean) => {
  locked = v;
};

/** Same error shape as a server 402 subscription_expired, but thrown before any network call. */
export function assertWritable(endpoint: string): void {
  // Login, activation and logout must keep working with an expired licence.
  if (!locked || endpoint.startsWith('/auth/')) return;
  throw Object.assign(new Error(licenceErrorMessage(402, 'subscription_expired')), {
    code: 'subscription_expired',
    status: 402,
  });
}
