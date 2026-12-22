import { BLOCKED_TEXT } from '@/lib/licence';
import { setLicenceLocked } from '@/lib/licenceLock';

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
  /** From GET /auth/me — true only for a demo tenant (tenants.is_demo). */
  tenant?: { isDemo: boolean };
}

export function isDemoSession(session: TenantSessionUser | null | undefined): boolean {
  return session?.tenant?.isDemo === true;
}

/**
 * A non-401 failure of the page-load /auth/me probe. Carries the HTTP status so the UI
 * can react, and a Serbian message fit to show the owner as-is — the raw
 * "Session bootstrap failed (403)" used to be rendered verbatim.
 */
export class SessionBootstrapError extends Error {
  constructor(readonly status: number) {
    super(sessionBootstrapMessage(status));
    this.name = 'SessionBootstrapError';
  }
}

export function sessionBootstrapMessage(status: number): string {
  if (status === 403) {
    return 'Nalog je prijavljen, ali restoran trenutno nema pristup Upravljanju lokalom (pretplata ne uključuje potreban modul). Obratite se podršci.';
  }
  if (status === 402) {
    return BLOCKED_TEXT; // same wording as the banner and the 402 on any other call
  }
  if (status >= 500) {
    return 'Server trenutno nije dostupan. Pokušajte ponovo za nekoliko trenutaka.';
  }
  return `Nije moguće učitati sesiju (greška ${status}). Pokušajte ponovo.`;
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
  setLicenceLocked(false); // a new session may be another restaurant
  csrfToken = nextCsrfToken ?? null;
  bootstrapResult = session;
  bootstrapPromise = null;
}

export function clearSessionMemory(): void {
  setLicenceLocked(false);
  csrfToken = null;
  bootstrapResult = undefined;
  bootstrapPromise = null;
}

export function markSessionUnauthenticated(): void {
  setLicenceLocked(false);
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
      if (!response.ok) throw new SessionBootstrapError(response.status);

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
