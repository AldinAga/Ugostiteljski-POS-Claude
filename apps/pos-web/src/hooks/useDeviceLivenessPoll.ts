import { useEffect } from 'react';
import { readDeviceCredential } from '@/utils/deviceCredential';
import { servedByGateway } from '@/utils/gatewayMode';
import { probeDeviceAccepted } from '@/utils/sessionAuth';

/**
 * How often an idle screen asks whether its terminal is still accepted. The gateway applies a
 * revocation within one cloud heartbeat (45 s); asking twice as often keeps "back to the code
 * screen within about a heartbeat" true without a request storm from a till nobody touches.
 */
export const DEVICE_LIVENESS_INTERVAL_MS = 30_000;

/**
 * While a screen that makes no requests of its own is open (the PIN screen), a terminal revoked
 * in Upravljanje lokalom would stay on it until its next request, so this polls
 * probeDeviceAccepted. Only in the gateway build and only for a paired till. It stops on unmount
 * and while the tab is hidden (a hidden tab is not on anyone's till, and browsers throttle its
 * timers anyway), and checks at once when the tab comes back.
 */
export function useDeviceLivenessPoll(): void {
  useEffect(() => {
    if (!servedByGateway() || !readDeviceCredential()) return;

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
  }, []);
}
