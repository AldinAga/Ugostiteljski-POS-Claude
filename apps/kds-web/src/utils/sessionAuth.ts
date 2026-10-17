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

/** The one page-load session probe shared by all concurrent callers. */
export function bootstrapSession(): Promise<SessionUser | null> {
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
