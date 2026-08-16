import { apiClient } from './client';
import { AuthTokens, User } from '../types';

export interface LoginInput {
  email: string;
  password: string;
  rememberMe?: boolean;
}

export interface LoginResponse {
  tokens: AuthTokens;
  user: User;
}

export interface RefreshResponse {
  accessToken: string;
  refreshToken?: string;
  expiresInSeconds?: number;
  accessTokenExpiresAt?: string;
}

/**
 * Auth API for owner mobile.
 * Uses real backend when available; falls back to mock in __DEV__ so the app is usable offline.
 */
export const authApi = {
  login: async (input: LoginInput): Promise<LoginResponse> => {
    try {
      const raw = await apiClient.post<{
        accessToken: string;
        refreshToken: string;
        expiresInSeconds?: number;
        accessTokenExpiresAt?: string;
        user?: User;
      }>('/auth/login', input);

      const expiresAt = raw.accessTokenExpiresAt
        ? new Date(raw.accessTokenExpiresAt).getTime()
        : Date.now() + (raw.expiresInSeconds ?? 3600) * 1000;

      const tokens: AuthTokens = {
        accessToken: raw.accessToken,
        refreshToken: raw.refreshToken,
        expiresAt,
      };

      let user = raw.user;
      if (!user) {
        user = await apiClient.get<User>('/auth/me');
      }

      return { tokens, user: normalizeUser(user) };
    } catch (error) {
      if (__DEV__) {
        console.warn('Auth API unavailable, using mock login:', error);
        return mockLogin(input.email);
      }
      throw error;
    }
  },

  me: async (): Promise<User> => {
    try {
      const user = await apiClient.get<User>('/auth/me');
      return normalizeUser(user);
    } catch (error) {
      if (__DEV__) {
        throw error;
      }
      throw error;
    }
  },

  refresh: async (refreshToken: string): Promise<AuthTokens> => {
    try {
      const raw = await apiClient.post<RefreshResponse>('/auth/refresh', { refreshToken });
      const expiresAt = raw.accessTokenExpiresAt
        ? new Date(raw.accessTokenExpiresAt).getTime()
        : Date.now() + (raw.expiresInSeconds ?? 3600) * 1000;

      return {
        accessToken: raw.accessToken,
        refreshToken: raw.refreshToken ?? refreshToken,
        expiresAt,
      };
    } catch (error) {
      if (__DEV__) {
        console.warn('Refresh API unavailable:', error);
        return {
          accessToken: 'mock_access_token_' + Date.now(),
          refreshToken,
          expiresAt: Date.now() + 3600000,
        };
      }
      throw error;
    }
  },

  logout: async (refreshToken?: string): Promise<void> => {
    try {
      await apiClient.post<void>('/auth/logout', { refreshToken });
    } catch (error) {
      // Best-effort logout; ignore network errors
      if (__DEV__) {
        console.warn('Logout API call failed (ignored):', error);
      }
    }
  },

  requestPasswordReset: async (email: string): Promise<void> => {
    try {
      await apiClient.post<void>('/auth/password-reset/request', { email });
    } catch (error) {
      if (__DEV__) {
        console.warn('Password reset API unavailable (mock success):', error);
        return;
      }
      throw error;
    }
  },
};

function normalizeUser(user: Partial<User> & { id: string; email: string }): User {
  return {
    id: user.id,
    email: user.email,
    firstName: user.firstName ?? 'Vlasnik',
    lastName: user.lastName ?? '',
    role: user.role ?? 'owner',
    restaurants: user.restaurants ?? [],
    createdAt: user.createdAt ?? new Date().toISOString(),
  };
}

function mockLogin(email: string): LoginResponse {
  const tokens: AuthTokens = {
    accessToken: 'mock_access_token_' + Date.now(),
    refreshToken: 'mock_refresh_token_' + Date.now(),
    expiresAt: Date.now() + 3600000,
  };

  const user: User = {
    id: '1',
    email,
    firstName: 'Milan',
    lastName: 'Petrovic',
    role: 'owner',
    restaurants: [],
    createdAt: new Date().toISOString(),
  };

  return { tokens, user };
}

export default authApi;