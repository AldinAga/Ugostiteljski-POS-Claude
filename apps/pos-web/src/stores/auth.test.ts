import { beforeEach, describe, expect, it, vi } from 'vitest';
import { clearSessionMemory } from '@/utils/sessionAuth';
import {
  clearEmployeeAssertion,
  readEmployeeAssertion,
  setEmployeeAssertion,
} from '@/utils/employeeAssertion';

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

  // The gateway refuses voids without a cloud-signed employee assertion, so the till fetches one
  // for the employee who just logged in and holds it in memory only.
  it('fetches the gateway employee assertion right after a PIN login', async () => {
    postMock
      .mockResolvedValueOnce({ verified: true, employeeId: 'emp-1', csrfToken: 'csrf-1' })
      .mockResolvedValueOnce({ assertion: 'signed-for-emp-1', expiresAt: '2099-01-01T00:00:00Z' });
    vi.spyOn(globalThis, 'fetch').mockRejectedValueOnce(new TypeError('Failed to fetch'));

    await useAuthStore.getState().loginWithPin('EMP001', '1234');

    expect(postMock).toHaveBeenCalledWith('/auth/gateway-assertion');
    expect(readEmployeeAssertion()).toBe('signed-for-emp-1');
  });

  it('a failed assertion fetch leaves none (voids refused), and the login still succeeds', async () => {
    setEmployeeAssertion('left-over-from-previous-user');
    postMock
      .mockResolvedValueOnce({ verified: true, employeeId: 'emp-1', csrfToken: 'csrf-1' })
      .mockRejectedValueOnce(new Error('503'));
    vi.spyOn(globalThis, 'fetch').mockRejectedValueOnce(new TypeError('Failed to fetch'));

    await useAuthStore.getState().loginWithPin('EMP001', '1234');

    expect(useAuthStore.getState().isAuthenticated).toBe(true);
    expect(readEmployeeAssertion()).toBeNull();
  });

  // Review M7: a shift can outlast the 12-hour assertion; re-fetch it before it expires.
  it('refreshes the assertion 10 minutes before it expires', async () => {
    vi.useFakeTimers();
    try {
      const now = Date.now();
      postMock
        .mockResolvedValueOnce({ verified: true, employeeId: 'emp-1', csrfToken: 'csrf-1' })
        .mockResolvedValueOnce({
          assertion: 'first',
          expiresAt: new Date(now + 60 * 60_000).toISOString(),
        })
        .mockResolvedValueOnce({
          assertion: 'second',
          expiresAt: new Date(now + 2 * 60 * 60_000).toISOString(),
        });
      vi.spyOn(globalThis, 'fetch').mockRejectedValueOnce(new TypeError('Failed to fetch'));

      await useAuthStore.getState().loginWithPin('EMP001', '1234');
      expect(readEmployeeAssertion()).toBe('first');

      await vi.advanceTimersByTimeAsync(49 * 60_000);
      expect(readEmployeeAssertion()).toBe('first');
      await vi.advanceTimersByTimeAsync(2 * 60_000);
      expect(readEmployeeAssertion()).toBe('second');
    } finally {
      clearEmployeeAssertion();
      vi.useRealTimers();
    }
  });

  it('logout drops the assertion so the next person at the till cannot use it', async () => {
    setEmployeeAssertion('signed-for-emp-1');
    postMock.mockResolvedValueOnce(undefined);

    await useAuthStore.getState().logout();

    expect(readEmployeeAssertion()).toBeNull();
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
