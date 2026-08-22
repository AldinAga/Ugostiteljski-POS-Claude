import { create } from 'zustand';
import { persist } from 'zustand/middleware';
import { apiClient } from '@/api/client';
import { getDefaultTenantId } from '@/lib/env';

export interface User {
  id: string;
  email: string;
  name: string;
  role: string;
  tenantId: string;
  permissions: string[];
}

// Real response shape of POST /auth/login (see
// apps/cloud-api/src/modules/auth/auth.controller.ts) — no `token`,
// `refreshToken`, or nested `user` object.
interface LoginResponse {
  accessToken: string;
  expiresIn: number;
  employee: {
    id: string;
    firstName: string;
    lastName: string;
    email: string;
  };
}

interface AuthState {
  user: User | null;
  token: string | null;
  isAuthenticated: boolean;
  isLoading: boolean;
  error: string | null;
  login: (email: string, password: string) => Promise<void>;
  logout: () => void;
  setUser: (user: User, token: string) => void;
  hasPermission: (permission: string) => boolean;
  hasRole: (role: string) => boolean;
  clearError: () => void;
}

export const useAuthStore = create<AuthState>()(
  persist(
    (set, get) => ({
      user: null,
      token: null,
      isAuthenticated: false,
      isLoading: false,
      error: null,

      login: async (email: string, password: string) => {
        set({ isLoading: true, error: null });

        const tenantId = getDefaultTenantId();
        if (!tenantId) {
          const message =
            'Aplikacija nije podešena: nedostaje NEXT_PUBLIC_DEFAULT_TENANT_ID. Obratite se administratoru.';
          set({ isLoading: false, error: message, isAuthenticated: false, user: null, token: null });
          throw new Error(message);
        }

        try {
          const response = await apiClient.post<LoginResponse>('/auth/login', {
            tenantId,
            email,
            password,
          });

          const user: User = {
            id: response.employee.id,
            email: response.employee.email,
            name: `${response.employee.firstName} ${response.employee.lastName}`.trim(),
            // cloud-api's /auth/login response does not include role or
            // permissions (those live behind GET /auth/me, which requires a
            // tenant-context mechanism not yet wired here) — default to an
            // empty permission set rather than fabricating access.
            role: '',
            tenantId,
            permissions: [],
          };

          apiClient.setToken(response.accessToken);
          set({
            user,
            token: response.accessToken,
            isAuthenticated: true,
            isLoading: false,
            error: null,
          });
        } catch (err) {
          const message = err instanceof Error ? err.message : 'Prijava nije uspela. Pokušajte ponovo.';
          set({ isLoading: false, error: message, isAuthenticated: false, user: null, token: null });
          throw err instanceof Error ? err : new Error(message);
        }
      },

      logout: () => {
        apiClient.setToken(null);
        set({ user: null, token: null, isAuthenticated: false, error: null });
      },

      setUser: (user: User, token: string) => {
        apiClient.setToken(token);
        set({ user, token, isAuthenticated: true });
      },

      hasPermission: (permission: string) => {
        const { user } = get();
        if (!user) return false;
        return user.permissions.includes('*') || user.permissions.includes(permission);
      },

      hasRole: (role: string) => {
        const { user } = get();
        if (!user) return false;
        return user.role === role;
      },

      clearError: () => set({ error: null }),
    }),
    {
      name: 'auth-storage',
      partialize: (state) => ({
        user: state.user,
        token: state.token,
        isAuthenticated: state.isAuthenticated,
      }),
      onRehydrateStorage: () => (state) => {
        // The apiClient singleton's in-memory token is lost on reload;
        // re-hydrate it from the persisted session so subsequent requests
        // stay authenticated.
        if (state?.token) {
          apiClient.setToken(state.token);
        }
      },
    }
  )
);
