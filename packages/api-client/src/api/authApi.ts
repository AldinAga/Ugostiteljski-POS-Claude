/**
 * Auth API module.
 */
import type { ApiClient } from '../client';
import type { AuthTokens, CurrentUser } from '../types';

export interface LoginInput {
  email: string;
  password: string;
  rememberMe?: boolean;
  tenantId?: string;
}

export interface RegisterInput {
  email: string;
  password: string;
  firstName: string;
  lastName: string;
}

export interface RefreshInput {
  refreshToken: string;
}

export interface ChangePasswordInput {
  currentPassword: string;
  newPassword: string;
}

export function createAuthApi(client: ApiClient) {
  return {
    /**
     * Authenticate user and return tokens.
     */
    login: (input: LoginInput) =>
      client.post<AuthTokens>('/auth/login', input),

    /**
     * Register a new user (if enabled by the backend).
     */
    register: (input: RegisterInput) =>
      client.post<AuthTokens>('/auth/register', input),

    /**
     * Refresh access token using a valid refresh token.
     */
    refresh: (input: RefreshInput) =>
      client.post<AuthTokens>('/auth/refresh', input),

    /**
     * Logout (invalidate refresh token on server).
     */
    logout: (refreshToken?: string) =>
      client.post<void>('/auth/logout', { refreshToken }),

    /**
     * Get current user profile.
     */
    me: () => client.get<CurrentUser>('/auth/me'),

    /**
     * Change password for the authenticated user.
     */
    changePassword: (input: ChangePasswordInput) =>
      client.post<void>('/auth/change-password', input),

    /**
     * Request a password reset email.
     */
    requestPasswordReset: (email: string) =>
      client.post<void>('/auth/password-reset/request', { email }),

    /**
     * Confirm password reset with a token.
     */
    confirmPasswordReset: (token: string, newPassword: string) =>
      client.post<void>('/auth/password-reset/confirm', { token, newPassword }),

    /**
     * Verify email with a token.
     */
    verifyEmail: (token: string) =>
      client.post<void>('/auth/email/verify', { token }),

    /**
     * Resend email verification.
     */
    resendVerificationEmail: () =>
      client.post<void>('/auth/email/resend-verification', {}),

    /**
     * Enable / disable 2FA for the user.
     */
    getTwoFactorStatus: () =>
      client.get<{ enabled: boolean; secret?: string }>('/auth/2fa'),
    enableTwoFactor: () =>
      client.post<{ secret: string; qrCode: string }>('/auth/2fa/enable', {}),
    disableTwoFactor: (code: string) =>
      client.post<void>('/auth/2fa/disable', { code }),
    verifyTwoFactor: (code: string) =>
      client.post<void>('/auth/2fa/verify', { code }),
  };
}

export type AuthApi = ReturnType<typeof createAuthApi>;