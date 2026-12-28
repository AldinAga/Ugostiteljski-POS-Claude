import { readDeviceCredential } from '@/utils/deviceCredential';
import {
  DEVICE_CREDENTIAL_HEADER,
  DEVICE_ID_HEADER,
  DEVICE_PENDING_MESSAGE,
  handleDeviceRejection,
  isDevicePendingBody,
  isDeviceRejectionBody,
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

const sessionHeaders = (): HeadersInit => ({ [COOKIE_CAPABLE_HEADER]: '1' });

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

/** The terminal's device headers for a raw fetch (gateway mode); empty when unpaired. */
export function deviceHeaders(): Record<string, string> {
  const device = readDeviceCredential();
  return device
    ? { [DEVICE_ID_HEADER]: device.deviceId, [DEVICE_CREDENTIAL_HEADER]: device.credential }
    : {};
}

/**
 * Asks the proxy whether this screen is still accepted, without any session. Twin of pos-web's
 * probeDeviceAccepted (apps/pos-web/src/utils/sessionAuth.ts); the two apps share no package for
 * this, so it is mirrored deliberately and the two must change together.
 *
 * It exists for screens that make no request of their own (the station picker), so a screen
 * revoked while it waits there would otherwise never notice. GET /auth/me passes the same device
 * authentication as every proxied call. Only a rejection BY CODE clears the credential: a plain
 * 401 (there is no staff session here), a 503 from a cloud outage, TERMINAL_PENDING and a failed
 * request say nothing about the screen being dead.
 */
export async function probeDeviceAccepted(): Promise<void> {
  if (!servedByGateway() || !readDeviceCredential()) return;
  let response: Response;
  try {
    response = await fetch(`${PROXIED_API_BASE}/auth/me`, {
      method: 'GET',
      headers: { [COOKIE_CAPABLE_HEADER]: '1', ...deviceHeaders() },
      cache: 'no-store',
    });
  } catch {
    return; // Gateway or network unreachable: nothing is known about the credential.
  }
  if (response.ok) return;
  const body = await response.json().catch(() => null);
  if (isDeviceRejectionBody(body)) handleDeviceRejection(body);
}

/** A refused terminal clears itself and lands on the code screen; anything else is an error. */
async function failRequest(response: Response, what: string): Promise<never> {
  let body: unknown;
  try {
    body = await response.clone().json();
  } catch {
    body = undefined;
  }
  if (isDeviceRejectionBody(body)) handleDeviceRejection(body);
  // Not dead, only not linked yet: keep the credential and say what is going on.
  // The error carries the response like an axios error does, so isConnectionOutage can tell a
  // proxy 502/503/504 from a refusal (401/403/423/429): without it every failure looked like a lost link.
  const withResponse = (message: string) =>
    Object.assign(new Error(message), { response: { status: response.status, data: body } });
  if (isDevicePendingBody(body)) throw withResponse(DEVICE_PENDING_MESSAGE);
  throw withResponse(`${what} failed (${response.status})`);
}

/** The one page-load session probe shared by all concurrent callers. */
export function bootstrapSession(): Promise<SessionUser | null> {
  // Behind the gateway there is no staff session to probe; the paired terminal is the identity.
  if (servedByGateway()) return Promise.resolve(null);
  if (bootstrapResult !== undefined) return Promise.resolve(bootstrapResult);
  if (bootstrapPromise) return bootstrapPromise;

  bootstrapPromise = fetch(`${PROXIED_API_BASE}/auth/me`, {
    method: 'GET',
    credentials: 'include',
    headers: sessionHeaders(),
    cache: 'no-store',
  })
    .then(async (response) => {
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

/** Fetches a new single-use ticket. Deliberately called once per WS attempt. */
export async function fetchWsTicket(): Promise<string> {
  if (servedByGateway()) {
    // The terminal's own credential asks the cloud (through the gateway's proxy) for a ticket for
    // the kitchen socket; there is no session and so no CSRF token.
    const response = await fetch(`${PROXIED_API_BASE}/auth/ws-ticket`, {
      method: 'POST',
      headers: deviceHeaders(),
      cache: 'no-store',
    });
    if (!response.ok) return failRequest(response, 'WebSocket ticket request');
    const result = (await response.json()) as WsTicketResponse;
    if (!result.ticket) throw new Error('WebSocket ticket response did not include a ticket');
    return result.ticket;
  }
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

/**
 * Gateway mode: a browser cannot put the credential headers on a WebSocket handshake, so the
 * gateway hands out a single-use 30-second ticket (POST /api/ws-ticket) that opens exactly one
 * socket. Fetched fresh before every (re)connect, and consumed by the gateway, which strips it
 * before the cloud sees the address.
 */
export async function fetchGatewayWsTicket(): Promise<string> {
  const response = await fetch('/api/ws-ticket', {
    method: 'POST',
    headers: deviceHeaders(),
    cache: 'no-store',
  });
  if (!response.ok) return failRequest(response, 'Gateway ticket request');
  const result = (await response.json()) as { ticket?: string };
  if (!result.ticket) throw new Error('Gateway ticket response did not include a ticket');
  return result.ticket;
}

export function proxiedWsUrl(): string {
  if (typeof window === 'undefined') return '/ws/kds';
  const protocol = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
  return `${protocol}//${window.location.host}/ws/kds`;
}
