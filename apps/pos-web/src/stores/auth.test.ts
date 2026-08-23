import { beforeEach, describe, expect, it, vi } from 'vitest';

const postMock = vi.fn();

vi.mock('@/api/client', () => ({
  apiClient: {
    post: (...args: unknown[]) => postMock(...args),
  },
}));

vi.mock('@/utils/config', () => ({
  config: {
    tenant: { defaultTenantId: 'tenant-1' },
    api: { baseUrl: 'http://localhost', timeout: 1000 },
  },
}));

// Imported after the mocks above so the store picks up the mocked modules.
const { useAuthStore } = await import('./auth');

function resetStore() {
  useAuthStore.setState({ user: null, isAuthenticated: false, isLoading: true, error: null });
  localStorage.clear();
}

describe('useAuthStore', () => {
  beforeEach(() => {
    postMock.mockReset();
    resetStore();
  });

  it('logs in successfully on a verified PIN and persists the session', async () => {
    postMock.mockResolvedValueOnce({
      verified: true,
      employeeId: 'emp-1',
      accessToken: 'token-abc',
      expiresIn: 900,
    });

    await useAuthStore.getState().loginWithPin('EMP001', '1234');

    const state = useAuthStore.getState();
    expect(state.isAuthenticated).toBe(true);
    expect(state.user).toEqual({ id: 'emp-1', employeeCode: 'EMP001', tenantId: 'tenant-1' });
    expect(state.error).toBeNull();
    expect(postMock).toHaveBeenCalledWith('/employees/verify-pin', {
      tenantId: 'tenant-1',
      employeeCode: 'EMP001',
      pin: '1234',
    });
    expect(localStorage.getItem('auth_token')).toBe('token-abc');
    expect(localStorage.getItem('auth_employee')).toContain('emp-1');
  });

  it('rejects and surfaces an error when the PIN is not verified', async () => {
    postMock.mockResolvedValueOnce({ verified: false });

    await expect(useAuthStore.getState().loginWithPin('EMP001', '0000')).rejects.toThrow();

    const state = useAuthStore.getState();
    expect(state.isAuthenticated).toBe(false);
    expect(state.user).toBeNull();
    expect(state.error).toMatch(/pogrešna/i);
    expect(localStorage.getItem('auth_token')).toBeNull();
  });

  it('surfaces a network error message instead of hanging silently', async () => {
    postMock.mockRejectedValueOnce(new Error('Network Error'));

    await expect(useAuthStore.getState().loginWithPin('EMP001', '1234')).rejects.toThrow();

    const state = useAuthStore.getState();
    expect(state.isLoading).toBe(false);
    expect(state.error).toBeTruthy();
  });

  it('logout clears the persisted session', async () => {
    postMock.mockResolvedValueOnce({
      verified: true,
      employeeId: 'emp-1',
      accessToken: 'token-abc',
      expiresIn: 900,
    });
    await useAuthStore.getState().loginWithPin('EMP001', '1234');

    useAuthStore.getState().logout();

    const state = useAuthStore.getState();
    expect(state.isAuthenticated).toBe(false);
    expect(state.user).toBeNull();
    expect(localStorage.getItem('auth_token')).toBeNull();
  });

  it('checkAuth restores a valid persisted session', async () => {
    localStorage.setItem('auth_token', 'token-xyz');
    localStorage.setItem(
      'auth_employee',
      JSON.stringify({ id: 'emp-2', employeeCode: 'EMP002', tenantId: 'tenant-1' })
    );
    localStorage.setItem('auth_expires_at', String(Date.now() + 60_000));

    await useAuthStore.getState().checkAuth();

    const state = useAuthStore.getState();
    expect(state.isAuthenticated).toBe(true);
    expect(state.user?.id).toBe('emp-2');
    expect(state.isLoading).toBe(false);
  });

  it('checkAuth logs out an expired session instead of trusting a stale token', async () => {
    localStorage.setItem('auth_token', 'token-xyz');
    localStorage.setItem(
      'auth_employee',
      JSON.stringify({ id: 'emp-2', employeeCode: 'EMP002', tenantId: 'tenant-1' })
    );
    localStorage.setItem('auth_expires_at', String(Date.now() - 1000));

    await useAuthStore.getState().checkAuth();

    const state = useAuthStore.getState();
    expect(state.isAuthenticated).toBe(false);
    expect(state.user).toBeNull();
    expect(localStorage.getItem('auth_token')).toBeNull();
  });
});
