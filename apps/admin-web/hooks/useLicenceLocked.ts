import { useSyncExternalStore } from 'react';
import {
  isLicenceLocked,
  isLicenceReadBlocked,
  licenceRefusalText,
  subscribeLicenceLock,
} from '@/lib/licenceLock';

/** True when reading is blocked too (suspended/revoked/cancelled/unknown/unrecognised 402). */
export function useLicenceReadBlocked(): boolean {
  return useSyncExternalStore(subscribeLicenceLock, isLicenceReadBlocked, () => false);
}

/** The sentence explaining why changes are refused, or null while nothing is locked. */
export function useLicenceRefusalText(): string | null {
  return useSyncExternalStore(subscribeLicenceLock, licenceRefusalText, () => null);
}

/** True only after a fetched EXPIRED status; loading/error/no provider = false. */
export function useLicenceLocked(): boolean {
  return useSyncExternalStore(subscribeLicenceLock, isLicenceLocked, () => false);
}
