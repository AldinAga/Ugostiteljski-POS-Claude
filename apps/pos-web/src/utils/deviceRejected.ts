import { clearDeviceCredential } from '@/utils/deviceCredential';
import { appPath } from '@/utils/gatewayMode';

/**
 * What a rejected device credential does, shared by the gateway client and the cloud client (the
 * cloud is reached through the gateway's proxy, so it can reject the same device). A module of
 * its own, importing no config, so the session code can use it without building an HTTP client.
 */

/** Header names must match DEVICE_ID_HEADER / DEVICE_CREDENTIAL_HEADER on the gateway. */
export const DEVICE_ID_HEADER = 'X-Device-ID';
export const DEVICE_CREDENTIAL_HEADER = 'X-Device-Credential';

/** Router path of the pairing screen ("Unesite kod"). Must match the route registered in App.tsx. */
export const PAIRING_ROUTE = '/pairing';

/**
 * Reaction to a gateway 401: drop the credential and go to the pairing screen.
 *
 * The gateway answers ONE uniform 401 for unknown device / revoked device / wrong credential
 * (device-auth.ts returns the same body for all three, on purpose — anything finer is a
 * device-id enumeration oracle). So this cannot and does not try to tell those cases apart, and
 * the cashier-facing copy on the pairing screen must not pretend to either. What all three mean
 * operationally is identical: the credential this terminal holds is dead and only a fresh
 * pairing brings it back.
 *
 * There is no retry and no refresh. A gateway credential has no refresh flow — it is minted once
 * at redemption and never reissued — so retrying a 401 can only ever produce another 401. Every
 * retry would also spend one of the ten failed-attempt slots the operator will need in a moment
 * to actually re-pair. Clear once, redirect once, stop.
 */
export function handleGatewayUnauthorized(): void {
  clearDeviceCredential();
  // appPath: behind the gateway the app lives under /kasa/, and a bare /pairing would leave it.
  if (window.location.pathname !== appPath(PAIRING_ROUTE)) {
    // Full navigation rather than a router push: this is called from an axios interceptor with
    // no router context, and a hard reload also drops any in-memory state built against the now
    // invalid credential. Same pattern as apiClient's 401 -> /login redirect.
    window.location.href = appPath(PAIRING_ROUTE);
  }
}

/**
 * True when a 401 body says the DEVICE was refused, as opposed to a staff session or PIN.
 * Two shapes reach the browser through the gateway's /api/backend proxy: the gateway's own
 * default-deny answer ({error:{code:'DEVICE_UNAUTHORIZED'}}), and the cloud's refusal of the
 * terminal identity the gateway forwarded ({message:'Invalid device credential'}).
 */
export function isDeviceRejectionBody(data: unknown): boolean {
  if (!data || typeof data !== 'object') return false;
  const body = data as { message?: unknown; error?: { code?: unknown } };
  return body.error?.code === 'DEVICE_UNAUTHORIZED' || body.message === 'Invalid device credential';
}
