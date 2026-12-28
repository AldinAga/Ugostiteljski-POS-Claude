import { useSyncExternalStore } from 'react';
import {
  getLicenceLock,
  getLicenceReason,
  licenceWriteBlock,
  subscribeLicenceLock,
} from './licenceLock';

export function useLicenceLock() {
  return useSyncExternalStore(subscribeLicenceLock, getLicenceLock, getLicenceLock);
}

export function useLicenceReason() {
  return useSyncExternalStore(subscribeLicenceLock, getLicenceReason, getLicenceReason);
}

/** Reason a write must be disabled right now, or null. Single source for every mutating control. */
export function useWriteBlock() {
  const code = useLicenceLock();
  const reason = useLicenceReason();
  return licenceWriteBlock(code, reason);
}
