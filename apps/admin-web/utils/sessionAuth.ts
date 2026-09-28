export const PROXY_IDENTITY_HEADER = 'x-proxy-identity';
export const COOKIE_CAPABLE_HEADER = 'x-client-cookie-capable';
export const CSRF_HEADER = 'x-csrf-token';
export const PROXIED_API_BASE = '/api/backend';

export interface TenantSessionUser {
  id: string;
  firstName: string | null;
  lastName: string | null;
  email: string | null;
  tenantId: string;
  permissions: string[];
  csrfToken: string;
  /** From GET /auth/me — true only for a central-admin demo tenant. */
  tenant?: { isDemo: boolean };
}

export function isDemoSession(session: TenantSessionUser | null | undefined): boolean {
  return session?.tenant?.isDemo === true;
}

let csrfToken: string | null = null;
let bootstrapResult: TenantSessionUser | null | undefined;
let bootstrapPromise: Promise<TenantSessionUser | null> | null = null;
let unauthorizedHandler: (() => void) | null = null;

export function getCsrfToken(): string | null {
  return csrfToken;
}

/**
 * Accept a newly-created browser session. Login does not contain the complete
 * /auth/me identity, so its old bootstrap cache must be invalidated. In
 * particular, a cached pre-login `null` must never survive a successful login.
 */
export function acceptSession(
  nextCsrfToken: string | undefined,
  session?: TenantSessionUser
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
export function bootstrapSession(): Promise<TenantSessionUser | null> {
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

      const session = (await response.json()) as TenantSessionUser;
      csrfToken = session.csrfToken;
      bootstrapResult = session;
      return session;
    })
    .finally(() => {
      bootstrapPromise = null;
    });

  return bootstrapPromise;
}
