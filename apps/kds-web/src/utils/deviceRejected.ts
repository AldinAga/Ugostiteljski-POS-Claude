import { clearBoardCaches } from '@/utils/clearBoardCaches';
import { clearDeviceCredential } from '@/utils/deviceCredential';
import { appPath } from '@/utils/gatewayMode';

/**
 * What a rejected device credential does. The cloud is reached through the gateway's proxy, so
 * either of them can reject the same screen; both answers end here.
 */

/** Header names must match DEVICE_ID_HEADER / DEVICE_CREDENTIAL_HEADER on the gateway. */
export const DEVICE_ID_HEADER = 'X-Device-ID';
export const DEVICE_CREDENTIAL_HEADER = 'X-Device-Credential';

/** Router path of the pairing screen ("Čeka odobrenje"): the login route renders it in gateway mode. */
export const PAIRING_ROUTE = '/login';

/**
 * Codes that say the TERMINAL itself is dead or unusable, matched on the code only (never on
 * message text, which the cloud also uses for failures that are not about this screen):
 *  - DEVICE_UNAUTHORIZED: the gateway's own default-deny answer ({error:{code}});
 *  - TERMINAL_NOT_LINKED: the gateway's 503 for a screen it paired without the cloud, which can
 *    never call the cloud and has to be approved again;
 *  - TERMINAL_REFUSED: the cloud's 401 once the gateway authenticated and the terminal is
 *    unknown, revoked or not this gateway's ({code} at the top level).
 * A plain 401 or a 503 without one of these codes (a cloud outage) is NOT a dead screen.
 */
const DEVICE_REJECTION_CODES = new Set([
  'DEVICE_UNAUTHORIZED',
  'TERMINAL_NOT_LINKED',
  'TERMINAL_REFUSED',
]);

export const REPAIR_NOTICE = 'Ekran treba ponovo povezati — zatražite odobrenje.';
/** `kds_`: the till shares this origin behind the gateway, and has notices of its own. */
const NOTICE_KEY = 'kds_pairing_notice';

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
 * TERMINAL_PENDING: the gateway's 503 for a till or screen that was approved on a till
 * while the internet was down and is not yet linked to the cloud. It is NOT a dead device: the
 * credential stays, the call just cannot succeed yet, and the person is told to wait.
 */
export const DEVICE_PENDING_MESSAGE = 'Uređaj se još povezuje sa oblakom. Sačekajte malo.';

export function isDevicePendingBody(data: unknown): boolean {
  if (!data || typeof data !== 'object') return false;
  const body = data as RejectionBody;
  return [body.code, body.error?.code].some((c) => c === 'TERMINAL_PENDING');
}

/** The board when the gateway's proxy could not reach the cloud (502/503/504, English body). */
export const BOARD_CLOUD_UNREACHABLE_MESSAGE =
  'Nema veze sa oblakom. Porudžbine se prikazuju čim se internet vrati.';
/** The manager PIN check, same failure: it needs the cloud. */
export const PIN_CLOUD_UNREACHABLE_MESSAGE =
  'Nema veze sa oblakom. Provera PIN-a radi čim se internet vrati.';
/** A 401 with no code: the cloud refused the GATEWAY's credential, not this screen. */
export const GATEWAY_NOT_LINKED_MESSAGE = 'Gateway nije povezan sa oblakom. Obratite se menadžeru.';

/**
 * What a failed cloud call says in Serbian, or null when it is none of the two cases: a proxy
 * failure (the cloud out of reach) or a codeless 401 (the gateway itself refused). A rejected or
 * pending screen carries its own code and words and is left to the client's interceptor.
 */
export function cloudFailureMessage(
  error: unknown,
  unreachable: string = BOARD_CLOUD_UNREACHABLE_MESSAGE
): string | null {
  const response = (error as { response?: { status?: number; data?: unknown } } | null)?.response;
  const data = response?.data;
  if (isDeviceRejectionBody(data) || isDevicePendingBody(data)) return null;
  const status = response?.status;
  if (status === 502 || status === 503 || status === 504) return unreachable;
  const code = (data as { code?: unknown } | undefined)?.code;
  if (status === 401 && code === undefined) return GATEWAY_NOT_LINKED_MESSAGE;
  return null;
}

/**
 * True when the failure is a lost link (no response at all, or the proxy's 502/503/504): the only
 * case where "check the network" and a reload are the right advice. A codeless 401, any other
 * 5xx or a pending/rejected screen is a different problem and gets its own text.
 */
export function isConnectionOutage(error: unknown): boolean {
  const response = (error as { response?: { status?: number; data?: unknown } } | null)?.response;
  if (!response) return true;
  if (isDeviceRejectionBody(response.data) || isDevicePendingBody(response.data)) return false;
  return response.status === 502 || response.status === 503 || response.status === 504;
}

/** The gateway's own Serbian wording for a rejection, when it sent one that names no admin. */
export function deviceRejectionMessage(data: unknown): string | undefined {
  const message = (data as RejectionBody | undefined)?.error?.message;
  return typeof message === 'string' && !/admin/i.test(message) ? message : undefined;
}

/** Leaves a line for the code screen to show once (it survives the reload that gets there). */
export function setPairingNotice(notice: string): void {
  try {
    sessionStorage.setItem(NOTICE_KEY, notice);
  } catch {
    // No storage: the code screen simply has no explanation.
  }
}

/** What the code screen says after a rejection; read once. */
export function takePairingNotice(): string | null {
  try {
    const notice = sessionStorage.getItem(NOTICE_KEY);
    sessionStorage.removeItem(NOTICE_KEY);
    return notice;
  } catch {
    return null;
  }
}

/**
 * A rejected screen drops its credential and lands on the code screen, told why. There is no
 * retry: a gateway credential is minted once and never refreshed, so a retry can only produce
 * another refusal. A full navigation (not a router push) because this runs from an axios
 * interceptor with no router, and a reload also drops state built on the dead credential.
 */
export function handleDeviceRejection(data?: unknown): void {
  clearDeviceCredential();
  clearBoardCaches();
  try {
    sessionStorage.setItem(NOTICE_KEY, deviceRejectionMessage(data) ?? REPAIR_NOTICE);
  } catch {
    // No storage: the code screen simply has no explanation.
  }
  if (window.location.pathname !== appPath(PAIRING_ROUTE)) {
    window.location.href = appPath(PAIRING_ROUTE);
  }
}
