import { AxiosHeaders, type InternalAxiosRequestConfig } from 'axios';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { withAuthHeaders } from './authHeaders';

/**
 * Contract tests for the owner-mobile auth API layer.
 *
 * These pin the client to the REAL cloud-api surface:
 *   apps/cloud-api/src/modules/auth/auth.controller.ts  (login / me only)
 *   apps/cloud-api/src/modules/auth/auth.dto.ts         (LoginDto requires tenantId)
 *   apps/cloud-api/src/modules/notifications/notifications.controller.ts
 */

const TENANT = '11111111-2222-3333-4444-555555555555';

const post = vi.fn();
const get = vi.fn();

vi.mock('./client', () => ({
  apiClient: {
    post: (...args: unknown[]) => post(...args),
    get: (...args: unknown[]) => get(...args),
  },
}));

// expo-constants pulls in native module bindings; the config layer only reads
// `expoConfig.extra`, so a minimal stub is enough.
vi.mock('expo-constants', () => ({
  default: { expoConfig: { extra: {} } },
}));

// The tenant is no longer baked into the build: it comes from
// POST /auth/login/discover, so every login call names it explicitly.
async function loadAuthApi() {
  vi.resetModules();
  return import('./authApi');
}

const LOGIN_RESPONSE = {
  accessToken: 'jwt-abc',
  expiresIn: 3600,
  employee: {
    id: 'emp-1',
    firstName: 'Milan',
    lastName: 'Petrovic',
    email: 'milan@example.com',
  },
};

beforeEach(() => {
  post.mockReset();
  get.mockReset();
});

describe('authApi.discoverTenants', () => {
  it('posts email+password to /auth/login/discover and returns the tenant list', async () => {
    const { authApi } = await loadAuthApi();
    post.mockResolvedValueOnce({ tenants: [{ tenantId: 't1', tenantName: 'Avlija' }] });

    await expect(authApi.discoverTenants({ email: 'a@b.rs', password: 'pw' })).resolves.toEqual([
      { tenantId: 't1', tenantName: 'Avlija' },
    ]);
    expect(post).toHaveBeenCalledWith('/auth/login/discover', { email: 'a@b.rs', password: 'pw' });
  });

  it('propagates a 401 instead of inventing an empty tenant list', async () => {
    const { authApi } = await loadAuthApi();
    const unauthorized = { isAxiosError: true, response: { status: 401, data: {} } };
    post.mockRejectedValueOnce(unauthorized);

    await expect(authApi.discoverTenants({ email: 'a@b.rs', password: 'x' })).rejects.toBe(
      unauthorized
    );
  });
});

describe('authApi.login', () => {
  it('POSTs /auth/login with exactly { tenantId, email, password }', async () => {
    const { authApi } = await loadAuthApi();
    post.mockResolvedValueOnce(LOGIN_RESPONSE);

    await authApi.login({ email: 'milan@example.com', password: 'secret', tenantId: TENANT });

    expect(post).toHaveBeenCalledTimes(1);
    const [url, body] = post.mock.calls[0];
    expect(url).toBe('/auth/login');
    // LoginDto: tenantId (@IsUUID), email, password. Nothing else.
    expect(body).toEqual({
      tenantId: TENANT,
      email: 'milan@example.com',
      password: 'secret',
    });
    // `rememberMe` was never part of the DTO and must not be sent.
    expect(Object.keys(body as object).sort()).toEqual(['email', 'password', 'tenantId']);
  });

  it('sends the chosen tenant and no tenant selector header afterwards', async () => {
    const { authApi } = await loadAuthApi();
    post.mockResolvedValueOnce(LOGIN_RESPONSE);

    const other = '99999999-8888-7777-6666-555555555555';
    const session = await authApi.login({ email: 'a@b.c', password: 'p', tenantId: other });

    expect((post.mock.calls[0][1] as { tenantId: string }).tenantId).toBe(other);

    const subsequentRequest = withAuthHeaders(
      {
        method: 'get',
        url: '/auth/me',
        headers: new AxiosHeaders(),
      } as InternalAxiosRequestConfig,
      session.tokens
    );
    const tenantSelector = subsequentRequest.headers.get('x-tenant-id');

    // TenancyGuard accepts an absent selector and derives the tenant from the
    // verified Bearer token. The old default header would mismatch `other`.
    expect(tenantSelector).toBeUndefined();
    expect(subsequentRequest.headers.get('Authorization')).toBe('Bearer jwt-abc');
  });

  it('parses the real { accessToken, expiresIn, employee } response shape', async () => {
    const { authApi } = await loadAuthApi();
    post.mockResolvedValueOnce(LOGIN_RESPONSE);

    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-01-01T00:00:00.000Z'));
    const { tokens, user } = await authApi.login({
      email: 'milan@example.com',
      password: 's',
      tenantId: TENANT,
    });
    vi.useRealTimers();

    expect(tokens.accessToken).toBe('jwt-abc');
    expect(tokens.expiresAt).toBe(Date.parse('2026-01-01T00:00:00.000Z') + 3600 * 1000);
    // No refresh token exists server-side, so none must be invented client-side.
    expect('refreshToken' in tokens).toBe(false);

    expect(user).toEqual({
      id: 'emp-1',
      email: 'milan@example.com',
      firstName: 'Milan',
      lastName: 'Petrovic',
      tenantId: TENANT,
      role: 'owner',
      restaurants: [],
    });
  });

  it('does not fall back to a fake session when the API rejects', async () => {
    const { authApi } = await loadAuthApi();
    post.mockRejectedValueOnce(Object.assign(new Error('Bad Request'), { status: 400 }));

    await expect(
      authApi.login({ email: 'a@b.c', password: 'p', tenantId: TENANT })
    ).rejects.toThrow('Bad Request');
  });

  it('does not call GET /auth/me during login (login already returns the employee)', async () => {
    const { authApi } = await loadAuthApi();
    post.mockResolvedValueOnce(LOGIN_RESPONSE);

    await authApi.login({ email: 'a@b.c', password: 'p', tenantId: TENANT });

    expect(get).not.toHaveBeenCalled();
  });
});

describe('authApi surface', () => {
  it('exposes no refresh() — cloud-api has no /auth/refresh route', async () => {
    const { authApi } = await loadAuthApi();
    expect((authApi as Record<string, unknown>).refresh).toBeUndefined();
  });

  it('exposes no requestPasswordReset() — cloud-api has no password-reset route', async () => {
    const { authApi } = await loadAuthApi();
    expect((authApi as Record<string, unknown>).requestPasswordReset).toBeUndefined();
  });

  it('logout() is local-only and makes no network call', async () => {
    const { authApi } = await loadAuthApi();

    await authApi.logout();

    expect(post).not.toHaveBeenCalled();
    expect(get).not.toHaveBeenCalled();
  });
});

describe('authApi.me', () => {
  it('GETs /auth/me and maps the payload onto User', async () => {
    const { authApi } = await loadAuthApi();
    get.mockResolvedValueOnce({
      id: 'emp-1',
      firstName: 'Milan',
      lastName: 'Petrovic',
      email: 'milan@example.com',
      tenantId: TENANT,
      permissions: ['reports.view'],
    });

    const user = await authApi.me();

    expect(get).toHaveBeenCalledWith('/auth/me');
    expect(user.id).toBe('emp-1');
    expect(user.tenantId).toBe(TENANT);
  });
});
