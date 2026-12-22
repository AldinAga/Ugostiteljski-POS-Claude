import { useEffect } from 'react';
import { AppState } from 'react-native';
import { licenseApi } from '../api/licenseApi';
import { getLicenceLock, subscribeLicenceLock } from './licenceLock';
import { startLicenceStatusPoll } from './licenceStatusPoll';

/** Mount once under the signed-in navigator, and only when config.features.license is on. */
export function useLicenceStatusPoll(enabled: boolean): void {
  useEffect(() => {
    if (!enabled) return;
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
  }, [enabled]);
}
