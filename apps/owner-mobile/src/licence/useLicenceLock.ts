import { useSyncExternalStore } from 'react';
import { getLicenceLock, subscribeLicenceLock } from './licenceLock';

export function useLicenceLock() {
  return useSyncExternalStore(subscribeLicenceLock, getLicenceLock, getLicenceLock);
}
