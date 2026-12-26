import { apiClient } from './client';
import { AuthTokens, User } from '../types';

/**
 * Auth API for owner-mobile, written against the REAL cloud-api contract.
 *
 * Routes that actually exist (apps/cloud-api/src/modules/auth/auth.controller.ts):
 *   POST /auth/register  (placeholder, unimplemented server-side)
 *   POST /auth/login/discover  (which tenants these credentials open)
 *   POST /auth/login
 *   GET  /auth/me
 *
 * Routes that DO NOT exist and are therefore not called from here:
 *   POST /auth/refresh                 -> no refresh-token flow server-side
 *   POST /auth/logout                  -> exists, but is the web cookie-session logout
 *   POST /auth/password-reset/request  -> no password-reset flow
 *
 * KNOWN LIMITATION (deliberate, not an oversight): cloud-api issues a single
 * short-lived access token and has no refresh endpoint. There is nothing to
 * refresh against, so this client does NOT attempt silent refresh. When the
 * access token expires the session is cleared and the user is asked to log in
 * again. If/when a refresh flow is added server-side, re-introduce it here and
 * in src/api/client.ts (the 401 interceptor) and src/stores/AuthContext.tsx.
 */

export interface LoginInput {
  email: string;
  password: string;
  /** From discoverTenants(); a build no longer carries a baked-in tenant. */
  tenantId: string;
}

export interface DiscoveredTenant {
  tenantId: string;
  tenantName: string;
}

/** Exactly what POST /auth/login returns. No refreshToken. */
export interface LoginApiResponse {
  accessToken: string;
  /** Seconds until the access token expires. */
  expiresIn: number;
  employee: {
    id: string;
    firstName: string;
    lastName: string;
    email: string;
  };
}

export interface LoginResponse {
  tokens: AuthTokens;
  user: User;
}

export const authApi = {
  /** POST /auth/login/discover — which tenants this email+password opens. 401 on a wrong password. */
  discoverTenants: async (input: {
    email: string;
    password: string;
  }): Promise<DiscoveredTenant[]> => {
    const res = await apiClient.post<{ tenants: DiscoveredTenant[] }>('/auth/login/discover', {
      email: input.email,
      password: input.password,
    });
    return res.tenants;
  },

  login: async (input: LoginInput): Promise<LoginResponse> => {
    const { tenantId } = input;

    // LoginDto requires exactly { tenantId, email, password }.
    // `rememberMe` was never part of the contract and is not sent.
    const raw = await apiClient.post<LoginApiResponse>('/auth/login', {
      tenantId,
      email: input.email,
      password: input.password,
    });

    const tokens: AuthTokens = {
      accessToken: raw.accessToken,
      expiresAt: Date.now() + (raw.expiresIn ?? 3600) * 1000,
    };

    return { tokens, user: normalizeEmployee(raw.employee, tenantId) };
  },

  /** Sirov GET /auth/me (za tenant.isDemo). Greške se propagiraju; DEMO sonda ih guta. */
  meRaw: (): Promise<unknown> => apiClient.get<unknown>('/auth/me'),

  me: async (): Promise<User> => {
    // GET /auth/me returns { id, firstName, lastName, email, tenantId, permissions }
    const me = await apiClient.get<{
      id: string;
      firstName: string;
      lastName: string;
      email: string;
      tenantId: string;
    }>('/auth/me');
    return normalizeEmployee(me, me.tenantId);
  },

  /**
   * Local-only logout. cloud-api's POST /auth/logout exists but is the
   * cookie-session logout (CSRF-checked, SkipAuth) for the web apps; it cannot
   * revoke this app's bearer token, so logout here stays local. All we can
   * honestly do is drop the token from the device. The actual storage clearing lives in AuthContext.clearSession().
   */
  logout: async (): Promise<void> => {
    // Intentionally a no-op network-wise. Kept as a function so callers keep a
    // single logout entry point if server-side revocation is added later.
    return;
  },
};

/**
 * cloud-api's employee payload is narrower than this app's `User` type
 * (no role / restaurants / createdAt — those have no source in the auth
 * response). The defaults below are display fallbacks, not server data.
 */
function normalizeEmployee(
  employee: { id: string; email: string; firstName?: string; lastName?: string },
  tenantId: string
): User {
  return {
    id: employee.id,
    email: employee.email,
    firstName: employee.firstName ?? '',
    lastName: employee.lastName ?? '',
    tenantId,
    role: 'owner',
    restaurants: [],
  };
}

export default authApi;
