import { readDeviceCredential } from '@/utils/deviceCredential';
import {
  DEVICE_CREDENTIAL_HEADER,
  DEVICE_ID_HEADER,
  handleDeviceRejection,
  isDevicePendingBody,
  isDeviceRejectionBody,
  DEVICE_PENDING_MESSAGE,
} from '@/utils/deviceRejected';
import { servedByGateway } from '@/utils/gatewayMode';

export const COOKIE_CAPABLE_HEADER = 'X-Client-Cookie-Capable';
export const CSRF_HEADER = 'X-CSRF-Token';
export const PROXIED_API_BASE = '/api/backend';

export interface SessionUser {
  id: string;
  firstName: string;
  lastName: string;
  email: string;
  tenantId: string;
  permissions: string[];
  csrfToken: string;
  /** From GET /auth/me — true only for a demo tenant (tenants.is_demo). */
  tenant?: { isDemo: boolean };
}

export function isDemoSession(session: SessionUser | null | undefined): boolean {
  return session?.tenant?.isDemo === true;
}

interface WsTicketResponse {
  ticket: string;
  expiresIn: number;
}

let csrfToken: string | null = null;
let bootstrapResult: SessionUser | null | undefined;
let bootstrapPromise: Promise<SessionUser | null> | null = null;
let unauthorizedHandler: (() => void) | null = null;

// Behind the gateway these raw fetches go through its proxy too, which wants the terminal's
// credential on every call; outside that mode the credential is never sent to the cloud.
const sessionHeaders = (): Record<string, string> => {
  const headers: Record<string, string> = { [COOKIE_CAPABLE_HEADER]: '1' };
  if (servedByGateway()) {
    const device = readDeviceCredential();
    if (device) {
      headers[DEVICE_ID_HEADER] = device.deviceId;
      headers[DEVICE_CREDENTIAL_HEADER] = device.credential;
    }
  }
  return headers;
};

export function getCsrfToken(): string | null {
  return csrfToken;
}

export function acceptSession(nextCsrfToken: string | undefined, session?: SessionUser): void {
  csrfToken = nextCsrfToken ?? null;
  bootstrapResult = session;
  bootstrapPromise = null;
}

export function clearSessionMemory(): void {
  csrfToken = null;
  bootstrapResult = undefined;
  bootstrapPromise = null;
}

export function setUnauthorizedHandler(handler: (() => void) | null): void {
  unauthorizedHandler = handler;
}

export function markSessionUnauthenticated(): void {
  csrfToken = null;
  bootstrapResult = null;
  bootstrapPromise = null;
}

export function notifyUnauthorized(): void {
  markSessionUnauthenticated();
  unauthorizedHandler?.();
}

/** The one page-load session probe shared by all concurrent callers. */
export function bootstrapSession(): Promise<SessionUser | null> {
  if (bootstrapResult !== undefined) return Promise.resolve(bootstrapResult);
  if (bootstrapPromise) return bootstrapPromise;
  // An unpaired till has nothing the gateway's proxy would accept: skip the doomed call, so the
  // pairing screen (and a #kod= fragment on its address) is not raced by a redirect.
  if (servedByGateway() && !readDeviceCredential()) return Promise.resolve(null);

  bootstrapPromise = fetch(`${PROXIED_API_BASE}/auth/me`, {
    method: 'GET',
    credentials: 'include',
    headers: sessionHeaders(),
    cache: 'no-store',
  })
    .then(async (response) => {
      // The proxy refusing the DEVICE (by code, at 401 or 503) is not a missing session: the till
      // itself is dead. Any other failure keeps the credential.
      if (servedByGateway() && !response.ok) {
        const body = await response
          .clone()
          .json()
          .catch(() => null);
        if (isDeviceRejectionBody(body)) {
          handleDeviceRejection(body);
          notifyUnauthorized();
          return null;
        }
        // Not dead, only not linked yet: keep the credential and say what is going on.
        if (isDevicePendingBody(body)) throw new Error(DEVICE_PENDING_MESSAGE);
      }
      if (response.status === 401) {
        notifyUnauthorized();
        return null;
      }
      if (!response.ok) throw new Error(`Session bootstrap failed (${response.status})`);

      const session = (await response.json()) as SessionUser;
      csrfToken = session.csrfToken;
      bootstrapResult = session;
      return session;
    })
    .finally(() => {
      bootstrapPromise = null;
    });

  return bootstrapPromise;
}

/**
 * Asks the proxy whether this TERMINAL is still accepted, without touching the staff session.
 *
 * It exists for screens that make no request of their own (the PIN screen), so a till revoked
 * while it sits there would otherwise never notice. GET /auth/me is cheap and goes through the
 * same device authentication as every proxied call, so a revoked or unlinked terminal answers
 * with the codes the rest of the app already acts on. It deliberately bypasses bootstrapSession:
 * that result is cached, and a probe must reach the server every time.
 *
 * Only a rejection BY CODE clears the credential. A plain 401 (no staff session, the normal state
 * of this screen), a 503 from a cloud outage, TERMINAL_PENDING and a failed request all leave
 * it alone: none of them says the till is dead, and a wrongly cleared credential costs a re-pair.
 */
export async function probeDeviceAccepted(): Promise<void> {
  if (!servedByGateway() || !readDeviceCredential()) return;
  let response: Response;
  try {
    response = await fetch(`${PROXIED_API_BASE}/auth/me`, {
      method: 'GET',
      credentials: 'include',
      headers: sessionHeaders(),
      cache: 'no-store',
    });
  } catch {
    return; // Gateway or network unreachable: nothing is known about the credential.
  }
  if (response.ok) return;
  const body = await response.json().catch(() => null);
  if (isDeviceRejectionBody(body)) handleDeviceRejection(body);
}

/** Fetches a new single-use ticket. Deliberately called once per WS attempt. */
export async function fetchWsTicket(): Promise<string> {
  await bootstrapSession();
  if (!csrfToken) throw new Error('Cannot issue a WebSocket ticket without an active session');

  const response = await fetch(`${PROXIED_API_BASE}/auth/ws-ticket`, {
    method: 'POST',
    credentials: 'include',
    headers: { ...sessionHeaders(), [CSRF_HEADER]: csrfToken },
    cache: 'no-store',
  });
  if (!response.ok) throw new Error(`WebSocket ticket request failed (${response.status})`);

  const result = (await response.json()) as WsTicketResponse;
  if (!result.ticket) throw new Error('WebSocket ticket response did not include a ticket');
  return result.ticket;
}

export function proxiedWsUrl(): string {
  if (typeof window === 'undefined') return '/ws/kds';
  const protocol = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
  return `${protocol}//${window.location.host}/ws/kds`;
}
