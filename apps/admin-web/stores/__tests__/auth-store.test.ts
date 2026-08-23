import { beforeEach, describe, expect, it, vi } from 'vitest';

const postMock = vi.fn();
const getMock = vi.fn();
const setTokenMock = vi.fn();

vi.mock('@/api/client', () => ({
  apiClient: {
    post: (...args: unknown[]) => postMock(...args),
    get: (...args: unknown[]) => getMock(...args),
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
    permissionsLoaded: false,
    permissionsError: null,
  });
  localStorage.clear();
}

describe('useAuthStore', () => {
  beforeEach(() => {
    postMock.mockReset();
    getMock.mockReset();
    setTokenMock.mockReset();
    resetStore();
  });

  it('logs in via POST /auth/login and then loads real permissions from GET /auth/me', async () => {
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
    getMock.mockResolvedValueOnce({
      id: 'emp-1',
      firstName: 'Ana',
      lastName: 'Anić',
      email: 'ana@pos.local',
      tenantId: 'tenant-1',
      permissions: ['tenancy.users.manage', 'analytics.reports.view'],
    });

    await useAuthStore.getState().login('ana@pos.local', 'correct-password');

    const state = useAuthStore.getState();
    expect(postMock).toHaveBeenCalledWith('/auth/login', {
      tenantId: 'tenant-1',
      email: 'ana@pos.local',
      password: 'correct-password',
    });
    expect(getMock).toHaveBeenCalledWith('/auth/me');
    expect(state.isAuthenticated).toBe(true);
    expect(state.token).toBe('real-access-token');
    expect(state.user).toEqual({
      id: 'emp-1',
      email: 'ana@pos.local',
      name: 'Ana Anić',
      role: '',
      tenantId: 'tenant-1',
      permissions: ['tenancy.users.manage', 'analytics.reports.view'],
    });
    expect(state.permissionsLoaded).toBe(true);
    expect(state.permissionsError).toBeNull();
    expect(state.error).toBeNull();
    expect(setTokenMock).toHaveBeenCalledWith('real-access-token');
    // No fake token should ever be generated.
    expect(state.token).not.toMatch(/^mock-jwt-token-/);
  });

  it('keeps the session but grants no permissions when GET /auth/me fails', async () => {
    postMock.mockResolvedValueOnce({
      accessToken: 'real-access-token',
      expiresIn: 900,
      employee: { id: 'emp-1', firstName: 'Ana', lastName: 'Anić', email: 'ana@pos.local' },
    });
    getMock.mockRejectedValueOnce(new Error('HTTP 500'));

    await useAuthStore.getState().login('ana@pos.local', 'correct-password');

    const state = useAuthStore.getState();
    expect(state.isAuthenticated).toBe(true);
    // Never fabricate access when the permission source is unreachable.
    expect(state.user?.permissions).toEqual([]);
    expect(state.permissionsLoaded).toBe(true);
    expect(state.permissionsError).toBe('HTTP 500');
    expect(state.hasPermission('tenancy.users.manage')).toBe(false);
  });

  it('drops the whole session when GET /auth/me reports the token is unauthorized', async () => {
    postMock.mockResolvedValueOnce({
      accessToken: 'stale-token',
      expiresIn: 900,
      employee: { id: 'emp-1', firstName: 'Ana', lastName: 'Anić', email: 'ana@pos.local' },
    });
    getMock.mockRejectedValueOnce(new Error('Unauthorized'));

    await useAuthStore.getState().login('ana@pos.local', 'correct-password');

    const state = useAuthStore.getState();
    expect(state.isAuthenticated).toBe(false);
    expect(state.user).toBeNull();
    expect(state.token).toBeNull();
    expect(setTokenMock).toHaveBeenCalledWith(null);
  });

  it('hasPermission reflects exactly what GET /auth/me returned', async () => {
    useAuthStore.setState({
      token: 'tok',
      isAuthenticated: true,
      user: { id: 'e', email: 'e@x', name: 'E', role: '', tenantId: 't', permissions: [] },
    });
    getMock.mockResolvedValueOnce({
      id: 'e',
      firstName: 'E',
      lastName: '',
      email: 'e@x',
      tenantId: 't',
      permissions: ['settings.manage'],
    });

    await useAuthStore.getState().fetchMe();

    expect(useAuthStore.getState().hasPermission('settings.manage')).toBe(true);
    expect(useAuthStore.getState().hasPermission('tenancy.roles.manage')).toBe(false);
  });

  it('rejects on wrong credentials and does not store a fake session', async () => {
    postMock.mockRejectedValueOnce(new Error('Invalid email or password'));

    await expect(useAuthStore.getState().login('ana@pos.local', 'wrong-password')).rejects.toThrow(
      'Invalid email or password'
    );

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
    getMock.mockResolvedValueOnce({
      id: 'emp-1',
      firstName: 'Ana',
      lastName: 'Anić',
      email: 'ana@pos.local',
      tenantId: 'tenant-1',
      permissions: [],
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
