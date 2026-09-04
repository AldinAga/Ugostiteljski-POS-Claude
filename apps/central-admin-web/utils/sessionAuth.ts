export const PROXY_IDENTITY_HEADER = 'x-proxy-identity';
export const COOKIE_CAPABLE_HEADER = 'x-client-cookie-capable';
export const CSRF_HEADER = 'x-csrf-token';
export const PROXIED_API_BASE = '/api/backend';

export type CentralAdminRole = 'super_admin' | 'support';

export interface CentralSessionUser {
  id: string;
  email: string;
  displayName: string | null;
  role: CentralAdminRole;
  csrfToken: string;
}

let csrfToken: string | null = null;
let bootstrapResult: CentralSessionUser | null | undefined;
let bootstrapPromise: Promise<CentralSessionUser | null> | null = null;
let unauthorizedHandler: (() => void) | null = null;

export function getCsrfToken(): string | null {
  return csrfToken;
}

/** Invalidates any cached pre-login result so /central/auth/me is re-read. */
export function acceptSession(
  nextCsrfToken: string | undefined,
  session?: CentralSessionUser
): void {
  csrfToken = nextCsrfToken ?? null;
  bootstrapResult = session;
  bootstrapPromise = null;
}

export function clearSessionMemory(): void {
  csrfToken = null;
  bootstrapResult = undefined;
  bootstrapPromise = null;
}

export function markSessionUnauthenticated(): void {
  csrfToken = null;
  bootstrapResult = null;
  bootstrapPromise = null;
}

export function setUnauthorizedHandler(handler: (() => void) | null): void {
  unauthorizedHandler = handler;
}

export function notifyUnauthorized(): void {
  markSessionUnauthenticated();
  unauthorizedHandler?.();
}

/** The page-load session probe shared by all concurrent callers. */
export function bootstrapSession(): Promise<CentralSessionUser | null> {
  if (bootstrapResult !== undefined) return Promise.resolve(bootstrapResult);
  if (bootstrapPromise) return bootstrapPromise;

  bootstrapPromise = fetch(`${PROXIED_API_BASE}/auth/me`, {
    method: 'GET',
    credentials: 'include',
    headers: { [COOKIE_CAPABLE_HEADER]: '1' },
    cache: 'no-store',
  })
    .then(async (response) => {
      if (response.status === 401) {
        notifyUnauthorized();
        return null;
      }
      if (!response.ok) throw new Error(`Session bootstrap failed (${response.status})`);

      const session = (await response.json()) as CentralSessionUser;
      csrfToken = session.csrfToken;
      bootstrapResult = session;
      return session;
    })
    .finally(() => {
      bootstrapPromise = null;
    });

  return bootstrapPromise;
}
