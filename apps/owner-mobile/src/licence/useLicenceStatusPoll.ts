import { useEffect } from 'react';
import { AppState } from 'react-native';
import { licenseApi } from '../api/licenseApi';
import { getLicenceLock, subscribeLicenceLock } from './licenceLock';
import { startLicenceStatusPoll } from './licenceStatusPoll';

/**
 * Mount once under the signed-in navigator. Deliberately not behind the licence-screen flag: the
 * lock banner shows with the flag off too, and must lift after a renewal. The poll itself only
 * runs while a lock is active (see licenceStatusPoll.ts).
 */
export function useLicenceStatusPoll(): void {
  useEffect(() => {
    return startLicenceStatusPoll({
      poll: () => licenseApi.status(),
      isLocked: () => getLicenceLock() !== null,
      subscribeLock: subscribeLicenceLock,
      isForeground: () => AppState.currentState === 'active',
      subscribeForeground: (listener) => {
        const sub = AppState.addEventListener('change', (s) => listener(s === 'active'));
        return () => sub.remove();
      },
    });
  }, []);
}
