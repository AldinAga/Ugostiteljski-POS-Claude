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

interface AuthState {
  user: CentralAdminUser | null;
  token: string | null;
  isAuthenticated: boolean;
  login: (email: string, password: string) => Promise<void>;
  logout: () => void;
  setUser: (user: CentralAdminUser, token: string) => void;
  hasPermission: (permission: string) => boolean;
}

export const useAuthStore = create<AuthState>()(
  persist(
    (set, get) => ({
      user: null,
      token: null,
      isAuthenticated: false,

      login: async (email: string, password: string) => {
        if (useMockApi()) {
          const mockUser: CentralAdminUser = {
            id: '1',
            email,
            name: 'Super Admin',
            role: 'super_admin',
            permissions: ['*'],
          };
          const mockToken = 'mock-central-jwt-' + Date.now();
          set({ user: mockUser, token: mockToken, isAuthenticated: true });
          return;
        }

        // Real API: POST /central/auth/login -> { token, expiresIn }. The endpoint does not
        // (yet) return a user profile, so role/permissions are a client-side placeholder until
        // the backend exposes one — treat this user object as provisional, not authoritative.
        const { token } = await centralApiClient.login(email, password);
        const user: CentralAdminUser = {
          id: email,
          email,
          name: email,
          role: 'super_admin',
          permissions: ['*'],
        };
        centralApiClient.setToken(token);
        set({ user, token, isAuthenticated: true });
      },

      logout: () => {
        centralApiClient.setToken(null);
        set({ user: null, token: null, isAuthenticated: false });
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
      }),
    }
  )
);
