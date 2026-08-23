import { describe, it, expect, vi, beforeEach } from 'vitest';

const mockLogin = vi.fn();
const mockVerifyMfa = vi.fn();
const mockSetToken = vi.fn();

vi.mock('@/api/client', () => ({
  centralApiClient: {
    login: (...args: unknown[]) => mockLogin(...args),
    verifyMfa: (...args: unknown[]) => mockVerifyMfa(...args),
    setToken: (...args: unknown[]) => mockSetToken(...args),
  },
}));

const mockUseMockApi = vi.fn();
vi.mock('@/lib/env', () => ({
  useMockApi: () => mockUseMockApi(),
  getApiUrl: () => 'http://localhost:3000/api/v1/central',
}));

import { useAuthStore } from '../auth-store';

function resetStore() {
  useAuthStore.setState({
    user: null,
    token: null,
    isAuthenticated: false,
    pendingMfaToken: null,
    pendingMfaEmail: null,
  });
}

describe('auth-store', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockUseMockApi.mockReturnValue(false);
    resetStore();
  });

  describe('login (real API, non-mock mode)', () => {
    it('logs in directly and sets isAuthenticated when MFA is not required', async () => {
      mockLogin.mockResolvedValue({ token: 'real-jwt', expiresIn: 3600 });

      const result = await useAuthStore.getState().login('admin@central.pos', 'secret');

      expect(result).toEqual({ mfaRequired: false });
      expect(mockSetToken).toHaveBeenCalledWith('real-jwt');

      const state = useAuthStore.getState();
      expect(state.isAuthenticated).toBe(true);
      expect(state.token).toBe('real-jwt');
      expect(state.user?.email).toBe('admin@central.pos');
      expect(state.pendingMfaToken).toBeNull();
      expect(state.pendingMfaEmail).toBeNull();
    });

    it('stores pendingMfaToken/pendingMfaEmail and does NOT authenticate when MFA is required', async () => {
      mockLogin.mockResolvedValue({
        mfaRequired: true,
        pendingToken: 'pending-abc',
        expiresIn: 300,
      });

      const result = await useAuthStore.getState().login('admin@central.pos', 'secret');

      expect(result).toEqual({ mfaRequired: true });
      expect(mockSetToken).not.toHaveBeenCalled();

      const state = useAuthStore.getState();
      expect(state.isAuthenticated).toBe(false);
      expect(state.user).toBeNull();
      expect(state.token).toBeNull();
      expect(state.pendingMfaToken).toBe('pending-abc');
      expect(state.pendingMfaEmail).toBe('admin@central.pos');
    });

    it('propagates errors from a rejected login call without mutating auth state', async () => {
      mockLogin.mockRejectedValue(new Error('Invalid credentials'));

      await expect(useAuthStore.getState().login('bad@central.pos', 'wrong')).rejects.toThrow(
        'Invalid credentials'
      );

      const state = useAuthStore.getState();
      expect(state.isAuthenticated).toBe(false);
      expect(state.pendingMfaToken).toBeNull();
    });
  });

  describe('verifyMfa', () => {
    it('exchanges the pending token + code for a real session and clears MFA state', async () => {
      useAuthStore.setState({
        pendingMfaToken: 'pending-abc',
        pendingMfaEmail: 'admin@central.pos',
      });
      mockVerifyMfa.mockResolvedValue({ token: 'real-jwt-2', expiresIn: 3600 });

      await useAuthStore.getState().verifyMfa('123456');

      expect(mockVerifyMfa).toHaveBeenCalledWith('pending-abc', '123456');
      expect(mockSetToken).toHaveBeenCalledWith('real-jwt-2');

      const state = useAuthStore.getState();
      expect(state.isAuthenticated).toBe(true);
      expect(state.token).toBe('real-jwt-2');
      expect(state.user?.email).toBe('admin@central.pos');
      expect(state.pendingMfaToken).toBeNull();
      expect(state.pendingMfaEmail).toBeNull();
    });

    it('throws when called with no MFA login in progress', async () => {
      await expect(useAuthStore.getState().verifyMfa('123456')).rejects.toThrow(
        'No MFA verification in progress'
      );
      expect(mockVerifyMfa).not.toHaveBeenCalled();
    });
  });

  describe('cancelMfa', () => {
    it('clears pending MFA state without authenticating', () => {
      useAuthStore.setState({
        pendingMfaToken: 'pending-abc',
        pendingMfaEmail: 'admin@central.pos',
      });

      useAuthStore.getState().cancelMfa();

      const state = useAuthStore.getState();
      expect(state.pendingMfaToken).toBeNull();
      expect(state.pendingMfaEmail).toBeNull();
      expect(state.isAuthenticated).toBe(false);
    });
  });

  describe('login (mock API mode)', () => {
    it('never calls the real API and authenticates immediately', async () => {
      mockUseMockApi.mockReturnValue(true);

      const result = await useAuthStore.getState().login('demo@central.pos', 'whatever');

      expect(result).toEqual({ mfaRequired: false });
      expect(mockLogin).not.toHaveBeenCalled();
      expect(useAuthStore.getState().isAuthenticated).toBe(true);
    });
  });

  describe('hasPermission', () => {
    it('returns false when there is no user', () => {
      expect(useAuthStore.getState().hasPermission('tenants.write')).toBe(false);
    });

    it('grants any permission for a wildcard user', async () => {
      mockLogin.mockResolvedValue({ token: 'real-jwt', expiresIn: 3600 });
      await useAuthStore.getState().login('admin@central.pos', 'secret');

      expect(useAuthStore.getState().hasPermission('anything.at.all')).toBe(true);
    });

    it('checks exact permission membership for a non-wildcard user', () => {
      useAuthStore.setState({
        user: {
          id: 'u1',
          email: 'support@central.pos',
          name: 'support@central.pos',
          role: 'support',
          permissions: ['tickets.read'],
        },
      });

      expect(useAuthStore.getState().hasPermission('tickets.read')).toBe(true);
      expect(useAuthStore.getState().hasPermission('tickets.write')).toBe(false);
    });
  });

  describe('logout', () => {
    it('clears auth state and the API client token', async () => {
      mockLogin.mockResolvedValue({ token: 'real-jwt', expiresIn: 3600 });
      await useAuthStore.getState().login('admin@central.pos', 'secret');

      useAuthStore.getState().logout();

      expect(mockSetToken).toHaveBeenCalledWith(null);
      const state = useAuthStore.getState();
      expect(state.user).toBeNull();
      expect(state.token).toBeNull();
      expect(state.isAuthenticated).toBe(false);
    });
  });
});
