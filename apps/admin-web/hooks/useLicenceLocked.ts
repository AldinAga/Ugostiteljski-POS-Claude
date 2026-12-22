import { useSyncExternalStore } from 'react';
import { isLicenceLocked, subscribeLicenceLock } from '@/lib/licenceLock';

/** True only after a fetched EXPIRED status; loading/error/no provider = false. */
export function useLicenceLocked(): boolean {
  return useSyncExternalStore(subscribeLicenceLock, isLicenceLocked, () => false);
}
