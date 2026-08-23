import { create } from 'zustand';
import { persist } from 'zustand/middleware';
import { centralApiClient } from '@/api/client';
import { useMockApi } from '@/lib/env';

export interface CentralAdminUser {
  id: string;
  email: string;
  name: string;
  role: 'super_admin' | 'support' | 'billing';
  permissions: string[];
}

export type LoginOutcome = { mfaRequired: true } | { mfaRequired: false };

interface AuthState {
  user: CentralAdminUser | null;
  token: string | null;
  isAuthenticated: boolean;
  /** Set while a login is waiting on the MFA step (POST /central/auth/mfa/verify). */
  pendingMfaToken: string | null;
  /** The email of the in-progress login, kept only for display in the MFA prompt. */
  pendingMfaEmail: string | null;
  login: (email: string, password: string) => Promise<LoginOutcome>;
  verifyMfa: (code: string) => Promise<void>;
  cancelMfa: () => void;
  logout: () => void;
  setUser: (user: CentralAdminUser, token: string) => void;
  hasPermission: (permission: string) => boolean;
}

function syntheticUser(email: string): CentralAdminUser {
  // Real API: POST /central/auth/login and mfa/verify don't (yet) return a user
  // profile, so role/permissions are a client-side placeholder until the backend
  // exposes one — treat this user object as provisional, not authoritative.
  return { id: email, email, name: email, role: 'super_admin', permissions: ['*'] };
}

export const useAuthStore = create<AuthState>()(
  persist(
    (set, get) => ({
      user: null,
      token: null,
      isAuthenticated: false,
      pendingMfaToken: null,
      pendingMfaEmail: null,

      login: async (email: string, password: string): Promise<LoginOutcome> => {
        if (useMockApi()) {
          const mockUser: CentralAdminUser = {
            id: '1',
            email,
            name: 'Super Admin',
            role: 'super_admin',
            permissions: ['*'],
          };
          const mockToken = 'mock-central-jwt-' + Date.now();
          set({
            user: mockUser,
            token: mockToken,
            isAuthenticated: true,
            pendingMfaToken: null,
            pendingMfaEmail: null,
          });
          return { mfaRequired: false };
        }

        const result = await centralApiClient.login(email, password);
        if (result.mfaRequired) {
          // Do NOT set isAuthenticated / user / token yet — the pendingToken
          // returned here is narrowly scoped server-side and cannot be used
          // against any real /central/* route, only mfa/verify.
          set({ pendingMfaToken: result.pendingToken, pendingMfaEmail: email });
          return { mfaRequired: true };
        }

        const user = syntheticUser(email);
        centralApiClient.setToken(result.token);
        set({
          user,
          token: result.token,
          isAuthenticated: true,
          pendingMfaToken: null,
          pendingMfaEmail: null,
        });
        return { mfaRequired: false };
      },

      /** Step 2 of MFA login: exchanges the pending token + a 6-digit code for a real session. */
      verifyMfa: async (code: string) => {
        const { pendingMfaToken, pendingMfaEmail } = get();
        if (!pendingMfaToken || !pendingMfaEmail) {
          throw new Error('No MFA verification in progress');
        }
        const { token } = await centralApiClient.verifyMfa(pendingMfaToken, code);
        const user = syntheticUser(pendingMfaEmail);
        centralApiClient.setToken(token);
        set({ user, token, isAuthenticated: true, pendingMfaToken: null, pendingMfaEmail: null });
      },

      /** Abandons an in-progress MFA login (e.g. user clicks "back" on the code prompt). */
      cancelMfa: () => {
        set({ pendingMfaToken: null, pendingMfaEmail: null });
      },

      logout: () => {
        centralApiClient.setToken(null);
        set({
          user: null,
          token: null,
          isAuthenticated: false,
          pendingMfaToken: null,
          pendingMfaEmail: null,
        });
      },

      setUser: (user: CentralAdminUser, token: string) => {
        set({ user, token, isAuthenticated: true });
      },

      hasPermission: (permission: string) => {
        const { user } = get();
        if (!user) return false;
        return user.permissions.includes('*') || user.permissions.includes(permission);
      },
    }),
    {
      name: 'central-auth-storage',
      partialize: (state) => ({
        user: state.user,
        token: state.token,
        isAuthenticated: state.isAuthenticated,
        // pendingMfaToken/pendingMfaEmail are deliberately NOT persisted — an
        // in-progress MFA login shouldn't survive a page reload/new tab; the
        // short pendingToken TTL server-side would make a stale one useless
        // anyway.
      }),
    }
  )
);
