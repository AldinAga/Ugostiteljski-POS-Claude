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

/** Router path of the pairing screen ("Čeka odobrenje"). Must match the route registered in App.tsx. */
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
 * when the till's pairing request is approved, and only an adoption on a new gateway address
 * replaces it — so retrying a 401 can only ever produce another 401, and every retry would spend
 * a slot of the gateway's pairing limiter the till needs to ask for approval again. Clear once,
 * redirect once, stop.
 */
export function handleGatewayUnauthorized(notice?: string): void {
  clearDeviceCredential();
  try {
    // The navigation below reloads the app; this is how the approval screen can still say why.
    sessionStorage.setItem(NOTICE_KEY, notice ?? REPAIR_NOTICE);
  } catch {
    // No storage: the approval screen simply has no explanation.
  }
  // appPath: behind the gateway the app lives under /kasa/, and a bare /pairing would leave it.
  if (window.location.pathname !== appPath(PAIRING_ROUTE)) {
    // Full navigation rather than a router push: this is called from an axios interceptor with
    // no router context, and a hard reload also drops any in-memory state built against the now
    // invalid credential. Same pattern as apiClient's 401 -> /login redirect.
    window.location.href = appPath(PAIRING_ROUTE);
  }
}

/**
 * Codes that say the TERMINAL itself is dead or unusable, matched on the code only (never on
 * message text, which the cloud also uses for failures that are not about this till):
 *  - DEVICE_UNAUTHORIZED: the gateway's own default-deny answer ({error:{code}});
 *  - TERMINAL_NOT_LINKED: the gateway's 503 for a till it paired without the cloud, which can
 *    never call the cloud and has to be approved again;
 *  - TERMINAL_REFUSED: the cloud's 401 once the gateway authenticated and the terminal is
 *    unknown, revoked or not this gateway's ({code} at the top level).
 * A plain 401, or a 503 without one of these codes (a cloud outage), is NOT a dead till.
 */
const DEVICE_REJECTION_CODES = new Set([
  'DEVICE_UNAUTHORIZED',
  'TERMINAL_NOT_LINKED',
  'TERMINAL_REFUSED',
]);

export const REPAIR_NOTICE = 'Terminal treba ponovo povezati — zatražite odobrenje.';
/** `pos_`: the kitchen screen shares this origin behind the gateway, and has notices of its own. */
const NOTICE_KEY = 'pos_pairing_notice';

interface RejectionBody {
  code?: unknown;
  message?: unknown;
  error?: { code?: unknown; message?: unknown };
}

export function isDeviceRejectionBody(data: unknown): boolean {
  if (!data || typeof data !== 'object') return false;
  const body = data as RejectionBody;
  return [body.code, body.error?.code].some(
    (c) => typeof c === 'string' && DEVICE_REJECTION_CODES.has(c)
  );
}

/**
 * TERMINAL_PENDING: the gateway's 503 for a till or screen that a manager approved on a till
 * while the internet was down and is not yet linked to the cloud. It is NOT a dead device: the
 * credential stays, the call just cannot succeed yet, and the person is told to wait.
 */
export const DEVICE_PENDING_MESSAGE = 'Uređaj se još povezuje sa oblakom. Sačekajte malo.';

export function isDevicePendingBody(data: unknown): boolean {
  if (!data || typeof data !== 'object') return false;
  const body = data as RejectionBody;
  return [body.code, body.error?.code].some((c) => c === 'TERMINAL_PENDING');
}

/** The gateway's own Serbian wording for a rejection, when it sent one that names no admin. */
export function deviceRejectionMessage(data: unknown): string | undefined {
  const message = (data as RejectionBody | undefined)?.error?.message;
  return typeof message === 'string' && !/admin/i.test(message) ? message : undefined;
}

/** Leaves a line for the approval screen to show once (it survives the reload that gets there). */
export function setPairingNotice(notice: string): void {
  try {
    sessionStorage.setItem(NOTICE_KEY, notice);
  } catch {
    // No storage: the approval screen simply has no explanation.
  }
}

/** What the approval screen says after a rejection; read once. */
export function takePairingNotice(): string | null {
  try {
    const notice = sessionStorage.getItem(NOTICE_KEY);
    sessionStorage.removeItem(NOTICE_KEY);
    return notice;
  } catch {
    return null;
  }
}

/** A rejected till clears its credential and lands on the approval screen, told why. */
export function handleDeviceRejection(data: unknown): void {
  handleGatewayUnauthorized(deviceRejectionMessage(data));
}
