import { create } from 'zustand';
import { persist } from 'zustand/middleware';
import { apiClient } from '@/api/client';
import { getDefaultTenantId } from '@/lib/env';
import { hasPermission } from '@/lib/permissions';

export interface User {
  id: string;
  email: string;
  name: string;
  /**
   * cloud-api exposes no role name to the caller: `POST /auth/login` returns
   * only `{ accessToken, expiresIn, employee }` and `GET /auth/me` returns
   * `{ id, firstName, lastName, email, tenantId, permissions }`. The employee's
   * role rows are readable only via `GET /employees/:id/roles`, which is itself
   * behind `@RequirePermission('tenancy.users.manage')` — so a manager without
   * user-admin rights could not read their own role name. All UI gating is
   * therefore permission-based; this stays empty rather than being guessed.
   */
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

// Real response shape of GET /auth/me (AuthController.me) — the only endpoint
// that returns the caller's effective permission keys.
interface MeResponse {
  id: string;
  firstName: string | null;
  lastName: string | null;
  email: string | null;
  tenantId: string;
  permissions: string[];
}

interface AuthState {
  user: User | null;
  token: string | null;
  isAuthenticated: boolean;
  isLoading: boolean;
  error: string | null;
  /**
   * False until the persisted session has been read back from localStorage.
   * Never persisted itself, and never true during SSR — consumers must not
   * decide "not signed in" before this flips.
   */
  hasHydrated: boolean;
  /** False until GET /auth/me has resolved (or definitively failed) this session. */
  permissionsLoaded: boolean;
  /** Set when GET /auth/me failed; permissions stay empty (deny-by-default). */
  permissionsError: string | null;
  login: (email: string, password: string) => Promise<void>;
  logout: () => void;
  /** Fetch the caller's employee record + effective permissions from GET /auth/me. */
  fetchMe: () => Promise<void>;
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
      hasHydrated: false,
      permissionsLoaded: false,
      permissionsError: null,

      login: async (email: string, password: string) => {
        set({ isLoading: true, error: null });

        const tenantId = getDefaultTenantId();
        if (!tenantId) {
          const message =
            'Aplikacija nije podešena: nedostaje NEXT_PUBLIC_DEFAULT_TENANT_ID. Obratite se administratoru.';
          set({
            isLoading: false,
            error: message,
            isAuthenticated: false,
            user: null,
            token: null,
          });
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
            // cloud-api's /auth/login response carries no role or permissions —
            // those come from GET /auth/me, fetched immediately below. Until it
            // resolves the caller holds nothing, rather than a fabricated set.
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
            permissionsLoaded: false,
            permissionsError: null,
          });

          // Load effective permissions before the dashboard renders. A failure
          // here must not undo a valid login — it just leaves the session with
          // no permissions, so every gated control stays hidden.
          await get().fetchMe();
        } catch (err) {
          const message =
            err instanceof Error ? err.message : 'Prijava nije uspela. Pokušajte ponovo.';
          set({
            isLoading: false,
            error: message,
            isAuthenticated: false,
            user: null,
            token: null,
          });
          throw err instanceof Error ? err : new Error(message);
        }
      },

      fetchMe: async () => {
        const { token, user } = get();
        if (!token) return;

        try {
          const me = await apiClient.get<MeResponse>('/auth/me');
          set({
            user: {
              id: me.id,
              email: me.email ?? user?.email ?? '',
              name: `${me.firstName ?? ''} ${me.lastName ?? ''}`.trim() || (user?.name ?? ''),
              role: '',
              tenantId: me.tenantId ?? user?.tenantId ?? '',
              permissions: Array.isArray(me.permissions) ? me.permissions : [],
            },
            isAuthenticated: true,
            permissionsLoaded: true,
            permissionsError: null,
          });
        } catch (err) {
          const message = err instanceof Error ? err.message : 'Nije moguće učitati ovlaštenja.';
          // An expired/invalid token means the whole session is dead — drop it
          // instead of leaving a half-authenticated shell around.
          if (/unauthorized/i.test(message) || /\b401\b/.test(message)) {
            get().logout();
            return;
          }
          // Any other failure: keep the session, grant nothing.
          set({ permissionsLoaded: true, permissionsError: message });
        }
      },

      logout: () => {
        apiClient.setToken(null);
        set({
          user: null,
          token: null,
          isAuthenticated: false,
          error: null,
          permissionsLoaded: false,
          permissionsError: null,
        });
      },

      setUser: (user: User, token: string) => {
        apiClient.setToken(token);
        set({
          user,
          token,
          isAuthenticated: true,
          permissionsLoaded: true,
          permissionsError: null,
        });
      },

      hasPermission: (permission: string) => hasPermission(get().user?.permissions, permission),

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
        // Only ever true in the browser: localStorage does not exist during
        // SSR/prerender, so the server render always sees `false` and shows a
        // loading shell instead of guessing at a session.
        useAuthStore.setState({ hasHydrated: true });
      },
    }
  )
);
