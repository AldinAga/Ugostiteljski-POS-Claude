import { beforeEach, describe, expect, it, vi } from 'vitest';
import { clearSessionMemory } from '@/utils/sessionAuth';

const postMock = vi.fn();
vi.mock('@/api/client', () => ({ apiClient: { post: (...args: unknown[]) => postMock(...args) } }));
vi.mock('@/utils/config', () => ({
  config: {
    tenant: { defaultTenantId: 'tenant-1' },
    api: { baseUrl: '/api/backend', timeout: 1000 },
  },
}));

const { useAuthStore } = await import('./auth');

describe('POS auth store', () => {
  beforeEach(() => {
    postMock.mockReset();
    clearSessionMemory();
    localStorage.clear();
    useAuthStore.setState({ user: null, isAuthenticated: false, isLoading: false, error: null });
  });

  it('establishes a cookie session without persisting the returned access token', async () => {
    const setItem = vi.spyOn(Storage.prototype, 'setItem');
    postMock.mockResolvedValueOnce({
      verified: true,
      employeeId: 'emp-1',
      accessToken: 'legacy-body-token',
      expiresIn: 900,
      csrfToken: 'csrf-1',
    });

    await useAuthStore.getState().loginWithPin('EMP001', '1234');

    expect(useAuthStore.getState()).toMatchObject({
      isAuthenticated: true,
      user: { id: 'emp-1', employeeCode: 'EMP001', tenantId: 'tenant-1' },
    });
    expect(setItem).not.toHaveBeenCalled();
    expect(localStorage.getItem('auth_token')).toBeNull();
  });

  // Final review I1: the till hides payment voids from users without payments.void, which needs
  // the permission list right after a PIN login too -- not only after a page reload.
  it('loads the effective permissions from /auth/me right after a PIN login', async () => {
    postMock.mockResolvedValueOnce({ verified: true, employeeId: 'emp-1', csrfToken: 'csrf-1' });
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          id: 'emp-1',
          firstName: 'Mika',
          lastName: 'Mikić',
          email: 'mika@example.com',
          tenantId: 'tenant-1',
          permissions: ['orders.create', 'payments.void'],
          csrfToken: 'csrf-1',
        }),
        { status: 200 }
      )
    );

    await useAuthStore.getState().loginWithPin('EMP001', '1234');

    expect(fetchSpy).toHaveBeenCalledWith('/api/backend/auth/me', expect.anything());
    expect(useAuthStore.getState().user).toMatchObject({
      id: 'emp-1',
      employeeCode: 'EMP001',
      permissions: ['orders.create', 'payments.void'],
    });
  });

  it('a PIN login still succeeds when the permission lookup fails, with no permissions (fail closed)', async () => {
    postMock.mockResolvedValueOnce({ verified: true, employeeId: 'emp-1', csrfToken: 'csrf-1' });
    vi.spyOn(globalThis, 'fetch').mockRejectedValueOnce(new TypeError('Failed to fetch'));

    await useAuthStore.getState().loginWithPin('EMP001', '1234');

    expect(useAuthStore.getState().isAuthenticated).toBe(true);
    expect(useAuthStore.getState().user?.permissions ?? []).toEqual([]);
  });

  it('bootstraps identity from /auth/me instead of browser storage', async () => {
    localStorage.setItem('auth_token', 'stale-token-that-must-be-ignored');
    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          id: 'emp-2',
          firstName: 'Ana',
          lastName: 'Anić',
          email: 'ana@example.com',
          tenantId: 'tenant-1',
          permissions: [],
          csrfToken: 'csrf-2',
        }),
        { status: 200 }
      )
    );

    await useAuthStore.getState().checkAuth();
    expect(useAuthStore.getState()).toMatchObject({
      isAuthenticated: true,
      user: { id: 'emp-2', firstName: 'Ana' },
    });
  });

  it('calls server logout before clearing local UI state', async () => {
    useAuthStore.setState({
      user: { id: 'emp-1', tenantId: 'tenant-1' },
      isAuthenticated: true,
    });
    let resolveLogout!: () => void;
    postMock.mockImplementationOnce(
      () => new Promise<void>((resolve) => (resolveLogout = resolve))
    );

    const logout = useAuthStore.getState().logout();
    expect(useAuthStore.getState().isAuthenticated).toBe(true);
    expect(postMock).toHaveBeenCalledWith('/auth/logout');
    resolveLogout();
    await logout;
    expect(useAuthStore.getState().isAuthenticated).toBe(false);
  });
});
