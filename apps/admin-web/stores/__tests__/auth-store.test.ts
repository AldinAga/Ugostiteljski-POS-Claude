import { beforeEach, describe, expect, it, vi } from 'vitest';

const postMock = vi.fn();
const setTokenMock = vi.fn();

vi.mock('@/api/client', () => ({
  apiClient: {
    post: (...args: unknown[]) => postMock(...args),
    setToken: (...args: unknown[]) => setTokenMock(...args),
  },
}));

vi.mock('@/lib/env', () => ({
  getDefaultTenantId: () => 'tenant-1',
}));

// Imported after the mocks above so the store picks up the mocked modules.
const { useAuthStore } = await import('../auth-store');

function resetStore() {
  useAuthStore.setState({
    user: null,
    token: null,
    isAuthenticated: false,
    isLoading: false,
    error: null,
  });
  localStorage.clear();
}

describe('useAuthStore', () => {
  beforeEach(() => {
    postMock.mockReset();
    setTokenMock.mockReset();
    resetStore();
  });

  it('logs in successfully via POST /auth/login and stores the real token', async () => {
    postMock.mockResolvedValueOnce({
      accessToken: 'real-access-token',
      expiresIn: 900,
      employee: {
        id: 'emp-1',
        firstName: 'Ana',
        lastName: 'Anić',
        email: 'ana@pos.local',
      },
    });

    await useAuthStore.getState().login('ana@pos.local', 'correct-password');

    const state = useAuthStore.getState();
    expect(postMock).toHaveBeenCalledWith('/auth/login', {
      tenantId: 'tenant-1',
      email: 'ana@pos.local',
      password: 'correct-password',
    });
    expect(state.isAuthenticated).toBe(true);
    expect(state.token).toBe('real-access-token');
    expect(state.user).toEqual({
      id: 'emp-1',
      email: 'ana@pos.local',
      name: 'Ana Anić',
      role: '',
      tenantId: 'tenant-1',
      permissions: [],
    });
    expect(state.error).toBeNull();
    expect(setTokenMock).toHaveBeenCalledWith('real-access-token');
    // No fake token should ever be generated.
    expect(state.token).not.toMatch(/^mock-jwt-token-/);
  });

  it('rejects on wrong credentials and does not store a fake session', async () => {
    postMock.mockRejectedValueOnce(new Error('Invalid email or password'));

    await expect(
      useAuthStore.getState().login('ana@pos.local', 'wrong-password')
    ).rejects.toThrow('Invalid email or password');

    const state = useAuthStore.getState();
    expect(state.isAuthenticated).toBe(false);
    expect(state.user).toBeNull();
    expect(state.token).toBeNull();
    expect(state.error).toBe('Invalid email or password');
    expect(setTokenMock).not.toHaveBeenCalled();
  });

  it('surfaces a clear error and does not authenticate when the tenant is not configured', async () => {
    const envModule = await import('@/lib/env');
    const spy = vi.spyOn(envModule, 'getDefaultTenantId').mockReturnValue('');

    await expect(useAuthStore.getState().login('ana@pos.local', 'x')).rejects.toThrow(
      /NEXT_PUBLIC_DEFAULT_TENANT_ID/
    );

    const state = useAuthStore.getState();
    expect(state.isAuthenticated).toBe(false);
    expect(postMock).not.toHaveBeenCalled();

    spy.mockRestore();
  });

  it('logout clears the session and the api client token', async () => {
    postMock.mockResolvedValueOnce({
      accessToken: 'real-access-token',
      expiresIn: 900,
      employee: { id: 'emp-1', firstName: 'Ana', lastName: 'Anić', email: 'ana@pos.local' },
    });
    await useAuthStore.getState().login('ana@pos.local', 'correct-password');

    useAuthStore.getState().logout();

    const state = useAuthStore.getState();
    expect(state.isAuthenticated).toBe(false);
    expect(state.user).toBeNull();
    expect(state.token).toBeNull();
    expect(setTokenMock).toHaveBeenCalledWith(null);
  });
});
