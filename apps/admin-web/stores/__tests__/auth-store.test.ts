import { beforeEach, describe, expect, it, vi } from 'vitest';

const postMock = vi.fn();
const bootstrapSessionMock = vi.fn();
const acceptSessionMock = vi.fn();
const clearSessionMemoryMock = vi.fn();
const markSessionUnauthenticatedMock = vi.fn();
const notifyUnauthorizedMock = vi.fn();

vi.mock('@/api/client', () => ({
  apiClient: { post: (...args: unknown[]) => postMock(...args) },
}));

vi.mock('@/utils/sessionAuth', () => ({
  acceptSession: (...args: unknown[]) => acceptSessionMock(...args),
  bootstrapSession: (...args: unknown[]) => bootstrapSessionMock(...args),
  clearSessionMemory: (...args: unknown[]) => clearSessionMemoryMock(...args),
  markSessionUnauthenticated: (...args: unknown[]) => markSessionUnauthenticatedMock(...args),
  notifyUnauthorized: (...args: unknown[]) => notifyUnauthorizedMock(...args),
  SessionBootstrapError: class SessionBootstrapError extends Error {
    constructor(readonly status: number) {
      super(`poruka ${status}`);
    }
  },
}));

vi.mock('@/lib/env', () => ({ getDefaultTenantId: () => 'tenant-1' }));

const { useAuthStore } = await import('../auth-store');

const session = {
  id: 'emp-1',
  firstName: 'Ana',
  lastName: 'Anić',
  email: 'ana@pos.local',
  tenantId: 'tenant-1',
  permissions: ['settings.manage'],
  csrfToken: 'csrf-1',
};

function resetStore() {
  useAuthStore.setState({
    user: null,
    isAuthenticated: false,
    isLoading: false,
    error: null,
    hasBootstrapped: false,
    permissionsLoaded: false,
    permissionsError: null,
  });
  localStorage.clear();
}

describe('admin auth store', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    resetStore();
  });

  it('removes a legacy persisted JWT when the store module initializes', async () => {
    localStorage.setItem(
      'auth-storage',
      JSON.stringify({ state: { token: 'legacy-jwt', isAuthenticated: true }, version: 0 })
    );
    vi.resetModules();

    await import('../auth-store');

    expect(localStorage.getItem('auth-storage')).toBeNull();
  });

  it('uses the tenant login DTO and authenticates only from GET /auth/me', async () => {
    postMock.mockResolvedValue({
      accessToken: 'must-not-be-stored',
      expiresIn: 900,
      employee: { id: 'emp-1', firstName: 'Ana', lastName: 'Anić', email: 'ana@pos.local' },
      csrfToken: 'csrf-1',
    });
    bootstrapSessionMock.mockResolvedValue(session);

    await useAuthStore.getState().login('ana@pos.local', 'correct-password');

    expect(postMock).toHaveBeenCalledWith('/auth/login', {
      tenantId: 'tenant-1',
      email: 'ana@pos.local',
      password: 'correct-password',
    });
    expect(acceptSessionMock).toHaveBeenCalledWith('csrf-1');
    expect(bootstrapSessionMock).toHaveBeenCalledOnce();
    expect(useAuthStore.getState()).toMatchObject({
      isAuthenticated: true,
      hasBootstrapped: true,
      user: {
        id: 'emp-1',
        email: 'ana@pos.local',
        name: 'Ana Anić',
        tenantId: 'tenant-1',
        permissions: ['settings.manage'],
      },
    });
    expect('token' in useAuthStore.getState()).toBe(false);
    expect(localStorage.getItem('auth-storage')).toBeNull();
  });

  it('does not grant authenticated state when bootstrap fails', async () => {
    bootstrapSessionMock.mockRejectedValue(new Error('offline'));

    await useAuthStore.getState().bootstrap();

    expect(useAuthStore.getState()).toMatchObject({
      user: null,
      isAuthenticated: false,
      hasBootstrapped: true,
      // Browser/network error text is English; the store substitutes Serbian.
      error: expect.stringMatching(/^Nije moguće proveriti sesiju/),
    });
  });

  it('shows the typed bootstrap error message as-is', async () => {
    const { SessionBootstrapError } = await import('@/utils/sessionAuth');
    bootstrapSessionMock.mockRejectedValue(new SessionBootstrapError(403));

    await useAuthStore.getState().bootstrap();

    expect(useAuthStore.getState().error).toBe('poruka 403');
  });

  it('calls server logout before clearing local session state', async () => {
    const events: string[] = [];
    postMock.mockImplementation(async () => events.push('server'));
    markSessionUnauthenticatedMock.mockImplementation(() => events.push('local'));
    useAuthStore.setState({
      user: { ...session, name: 'Ana Anić', role: '' },
      isAuthenticated: true,
    });

    await useAuthStore.getState().logout();

    expect(postMock).toHaveBeenCalledWith('/auth/logout', undefined);
    expect(events).toEqual(['server', 'local']);
    expect(useAuthStore.getState().isAuthenticated).toBe(false);
    expect(notifyUnauthorizedMock).toHaveBeenCalledOnce();
  });

  it('explicitly records a server logout failure while still dropping local authority', async () => {
    postMock.mockRejectedValue(new Error('offline'));
    useAuthStore.setState({
      user: { ...session, name: 'Ana Anić', role: '' },
      isAuthenticated: true,
    });

    await useAuthStore.getState().logout();

    expect(useAuthStore.getState().isAuthenticated).toBe(false);
    expect(useAuthStore.getState().error).toContain('offline');
  });
});
