import type { DiscoveredTenant, LoginResponse } from '../api/authApi';
import { setLicenceLock } from '../licence/licenceLock';
import { advanceSessionEpoch } from '../utils/sessionEpoch';

/**
 * The sign-in / sign-out sequence behind AuthContext, as a pure module so it
 * is testable in node (vitest here has no React renderer). AuthContext keeps
 * only React state; every ordering rule that matters lives here:
 *
 *  - one tenant signs straight in; several return the list for the picker;
 *  - the credentials are held ONLY between discover and the picker's choice,
 *    and are dropped on every exit (choice, failure, cancel);
 *  - push registration starts only after the session is persisted;
 *  - logout removes the push token (best effort) BEFORE clearing the session,
 *    because the DELETE needs the still-valid bearer token.
 */
export interface AuthFlowDeps {
  discover(input: { email: string; password: string }): Promise<DiscoveredTenant[]>;
  login(input: { email: string; password: string; tenantId: string }): Promise<LoginResponse>;
  persistSession(res: LoginResponse): Promise<void>;
  /** Fire-and-forget; must not throw into the login path. */
  startPushRegistration(): void;
  unregisterPush(): Promise<void>;
  clearSession(): Promise<void>;
}

/** Defence in depth: today the server 401s instead of returning an empty list. */
export class NoTenantsError extends Error {
  constructor() {
    super('Discover returned no tenants');
    this.name = 'NoTenantsError';
  }
}

export interface AuthFlow {
  login(email: string, password: string): Promise<{ pickTenant: DiscoveredTenant[] } | void>;
  loginToTenant(tenantId: string): Promise<void>;
  cancelTenantPick(): void;
  logout(): Promise<void>;
  /** For tests and assertions only: whether credentials are currently held. */
  hasPendingCredentials(): boolean;
}

export function createAuthFlow(deps: AuthFlowDeps): AuthFlow {
  let pending: { email: string; password: string } | null = null;

  const finish = async (email: string, password: string, tenantId: string) => {
    const res = await deps.login({ email, password, tenantId });
    await deps.persistSession(res);
    // New tenant or account: its predecessor's lock says nothing about it, and answers still in
    // flight for the predecessor must not set or lift this one's banner. After persist, so a
    // request sent while the old token is still stored is fenced too.
    advanceSessionEpoch();
    setLicenceLock(null);
    deps.startPushRegistration();
  };

  return {
    async login(email, password) {
      pending = null;
      const tenants = await deps.discover({ email, password });
      if (tenants.length === 0) throw new NoTenantsError();
      if (tenants.length === 1) {
        await finish(email, password, tenants[0].tenantId);
        return;
      }
      pending = { email, password };
      return { pickTenant: tenants };
    },

    async loginToTenant(tenantId) {
      const held = pending;
      if (!held) throw new Error('Prijava je istekla, pokušajte ponovo.');
      pending = null;
      await finish(held.email, held.password, tenantId);
    },

    cancelTenantPick() {
      pending = null;
    },

    async logout() {
      pending = null;
      try {
        await deps.unregisterPush();
      } catch {
        // Keychain or network errors included: nothing may keep someone
        // signed in on a shared phone.
      }
      await deps.clearSession();
    },

    hasPendingCredentials: () => pending !== null,
  };
}
