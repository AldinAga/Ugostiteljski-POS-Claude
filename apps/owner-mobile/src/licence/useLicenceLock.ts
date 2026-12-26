import { useSyncExternalStore } from 'react';
import { getLicenceLock, getLicenceReason, subscribeLicenceLock } from './licenceLock';

export function useLicenceLock() {
  return useSyncExternalStore(subscribeLicenceLock, getLicenceLock, getLicenceLock);
}

export function useLicenceReason() {
  return useSyncExternalStore(subscribeLicenceLock, getLicenceReason, getLicenceReason);
}
