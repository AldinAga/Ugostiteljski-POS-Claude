import { beforeEach, describe, expect, it, vi } from 'vitest';

const loginMock = vi.fn();
const verifyMfaMock = vi.fn();
const postMock = vi.fn();
const bootstrapSessionMock = vi.fn();
const acceptSessionMock = vi.fn();
const clearSessionMemoryMock = vi.fn();
const markSessionUnauthenticatedMock = vi.fn();
const notifyUnauthorizedMock = vi.fn();

vi.mock('@/api/client', () => ({
  centralApiClient: {
    login: (...args: unknown[]) => loginMock(...args),
    verifyMfa: (...args: unknown[]) => verifyMfaMock(...args),
    post: (...args: unknown[]) => postMock(...args),
  },
}));

vi.mock('@/utils/sessionAuth', () => ({
  acceptSession: (...args: unknown[]) => acceptSessionMock(...args),
  bootstrapSession: (...args: unknown[]) => bootstrapSessionMock(...args),
  clearSessionMemory: (...args: unknown[]) => clearSessionMemoryMock(...args),
  markSessionUnauthenticated: (...args: unknown[]) => markSessionUnauthenticatedMock(...args),
  notifyUnauthorized: (...args: unknown[]) => notifyUnauthorizedMock(...args),
}));

const { useAuthStore } = await import('../auth-store');

const supportSession = {
  id: 'central-1',
  email: 'support@central.pos',
  displayName: 'Support Operator',
  role: 'support' as const,
  csrfToken: 'central-csrf',
};

function resetStore() {
  useAuthStore.setState({
    user: null,
    isAuthenticated: false,
    isLoading: false,
    hasBootstrapped: false,
    error: null,
    pendingMfaToken: null,
    pendingMfaEmail: null,
  });
  localStorage.clear();
}

describe('central auth store', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    resetStore();
  });

  it('removes a legacy persisted JWT when the store module initializes', async () => {
    localStorage.setItem(
      'central-auth-storage',
      JSON.stringify({ state: { token: 'legacy-jwt', isAuthenticated: true }, version: 0 })
    );
    vi.resetModules();

    await import('../auth-store');

    expect(localStorage.getItem('central-auth-storage')).toBeNull();
  });

  it('keeps the central token field distinct but never stores it or fabricates identity', async () => {
    loginMock.mockResolvedValue({
      token: 'must-not-be-stored',
      expiresIn: 3600,
      csrfToken: 'central-csrf',
    });
    bootstrapSessionMock.mockResolvedValue(supportSession);

    await expect(useAuthStore.getState().login('support@central.pos', 'secret')).resolves.toEqual({
      mfaRequired: false,
    });

    // Third arg is the Turnstile token — undefined when none was supplied.
    expect(loginMock).toHaveBeenCalledWith('support@central.pos', 'secret', undefined);
    expect(acceptSessionMock).toHaveBeenCalledWith('central-csrf');
    expect(useAuthStore.getState().user).toEqual({
      id: 'central-1',
      email: 'support@central.pos',
      name: 'Support Operator',
      role: 'support',
    });
    expect('token' in useAuthStore.getState()).toBe(false);
    expect('permissions' in (useAuthStore.getState().user ?? {})).toBe(false);
    expect(localStorage.getItem('central-auth-storage')).toBeNull();
  });

  it('does not create a cookie session or authenticate for an MFA-pending response', async () => {
    loginMock.mockResolvedValue({ mfaRequired: true, pendingToken: 'pending-1', expiresIn: 300 });

    await expect(useAuthStore.getState().login('admin@central.pos', 'secret')).resolves.toEqual({
      mfaRequired: true,
    });

    expect(acceptSessionMock).not.toHaveBeenCalled();
    expect(bootstrapSessionMock).not.toHaveBeenCalled();
    expect(useAuthStore.getState()).toMatchObject({
      isAuthenticated: false,
      user: null,
      pendingMfaToken: 'pending-1',
      pendingMfaEmail: 'admin@central.pos',
    });
  });

  it('derives the real role from /auth/me after MFA verification', async () => {
    useAuthStore.setState({ pendingMfaToken: 'pending-1', pendingMfaEmail: 'admin@central.pos' });
    verifyMfaMock.mockResolvedValue({
      token: 'central-token',
      expiresIn: 3600,
      csrfToken: 'csrf-2',
    });
    bootstrapSessionMock.mockResolvedValue({
      ...supportSession,
      role: 'super_admin',
      csrfToken: 'csrf-2',
    });

    await useAuthStore.getState().verifyMfa('123456');

    expect(verifyMfaMock).toHaveBeenCalledWith('pending-1', '123456');
    expect(acceptSessionMock).toHaveBeenCalledWith('csrf-2');
    expect(useAuthStore.getState().user?.role).toBe('super_admin');
    expect(useAuthStore.getState().pendingMfaToken).toBeNull();
  });

  it('does not grant authenticated state when bootstrap fails', async () => {
    bootstrapSessionMock.mockRejectedValue(new Error('offline'));

    await useAuthStore.getState().bootstrap();

    expect(useAuthStore.getState()).toMatchObject({
      user: null,
      isAuthenticated: false,
      hasBootstrapped: true,
      error: 'offline',
    });
  });

  it('calls central server logout before local teardown', async () => {
    const events: string[] = [];
    postMock.mockImplementation(async () => events.push('server'));
    markSessionUnauthenticatedMock.mockImplementation(() => events.push('local'));
    useAuthStore.setState({
      user: { id: 'central-1', email: 'a@x', name: 'A', role: 'super_admin' },
      isAuthenticated: true,
    });

    await useAuthStore.getState().logout();

    expect(postMock).toHaveBeenCalledWith('/auth/logout', undefined);
    expect(events).toEqual(['server', 'local']);
    expect(useAuthStore.getState().isAuthenticated).toBe(false);
    expect(notifyUnauthorizedMock).toHaveBeenCalledOnce();
  });
});
