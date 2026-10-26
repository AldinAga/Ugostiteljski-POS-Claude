import { useEffect } from 'react';
import { readDeviceCredential } from '@/utils/deviceCredential';
import { servedByGateway } from '@/utils/gatewayMode';
import { probeDeviceAccepted } from '@/utils/sessionAuth';

/**
 * How often an idle screen asks whether it is still accepted. The gateway applies a revocation
 * within one cloud heartbeat (45 s); asking every 30 s keeps "back to the code screen within about
 * a heartbeat" true without a request storm from a screen nobody touches.
 */
export const DEVICE_LIVENESS_INTERVAL_MS = 30_000;

/**
 * Twin of pos-web's hook of the same name (apps/pos-web/src/hooks/useDeviceLivenessPoll.ts); no
 * shared package fits, so the two are mirrored and must change together.
 *
 * While a screen that makes no requests of its own is open (the station picker), a screen revoked
 * in Upravljanje lokalom would stay on it until its next request, so this polls
 * probeDeviceAccepted. Only in the gateway build and only with a stored credential. It stops on
 * unmount and while the tab is hidden, and checks at once when the tab comes back.
 */
export function useDeviceLivenessPoll(enabled = true): void {
  useEffect(() => {
    if (!enabled || !servedByGateway() || !readDeviceCredential()) return;

    let timer: ReturnType<typeof setInterval> | null = null;
    let stopped = false;

    const probe = () => {
      // A rejection clears the credential and navigates away; nothing further to poll then.
      if (stopped || !readDeviceCredential()) return;
      void probeDeviceAccepted();
    };
    const start = () => {
      if (timer === null) timer = setInterval(probe, DEVICE_LIVENESS_INTERVAL_MS);
    };
    const stop = () => {
      if (timer !== null) clearInterval(timer);
      timer = null;
    };
    const onVisibility = () => {
      if (document.hidden) {
        stop();
      } else {
        probe();
        start();
      }
    };

    if (!document.hidden) start();
    document.addEventListener('visibilitychange', onVisibility);
    return () => {
      stopped = true;
      stop();
      document.removeEventListener('visibilitychange', onVisibility);
    };
  }, [enabled]);
}
