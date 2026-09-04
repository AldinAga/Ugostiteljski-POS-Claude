import { create } from 'zustand';
import { authApi, type LoginRequest } from '@/api/endpoints';
import {
  acceptSession,
  bootstrapSession,
  clearSessionMemory,
  setUnauthorizedHandler,
  type SessionUser,
} from '@/utils/sessionAuth';

export interface AuthUser {
  id: string;
  firstName: string;
  lastName: string;
  email: string;
  tenantId: string;
  permissions: string[];
}

interface AuthState {
  user: AuthUser | null;
  isAuthenticated: boolean;
  isLoading: boolean;
  error: string | null;
  bootstrap: () => Promise<void>;
  login: (request: LoginRequest) => Promise<void>;
  logout: () => Promise<void>;
  clearSession: () => void;
}

function toAuthUser(session: SessionUser): AuthUser {
  return {
    id: session.id,
    firstName: session.firstName,
    lastName: session.lastName,
    email: session.email,
    tenantId: session.tenantId,
    permissions: session.permissions,
  };
}

async function clearSessionCaches(): Promise<void> {
  if (typeof caches === 'undefined') return;
  const names = await caches.keys();
  await Promise.all(
    names
      .filter((name) => name === 'api-cache' || name.includes('kds-session-api'))
      .map((name) => caches.delete(name))
  );
}

// One-time migration cleanup for the former Zustand-persisted bearer token.
if (typeof localStorage !== 'undefined') {
  localStorage.removeItem(import.meta.env.VITE_AUTH_TOKEN_KEY || 'kds_auth_token');
}

export const useAuthStore = create<AuthState>((set) => ({
  user: null,
  isAuthenticated: false,
  isLoading: true,
  error: null,

  bootstrap: async () => {
    set({ isLoading: true });
    try {
      const session = await bootstrapSession();
      set({
        user: session ? toAuthUser(session) : null,
        isAuthenticated: Boolean(session),
        isLoading: false,
        error: null,
      });
    } catch {
      set({
        user: null,
        isAuthenticated: false,
        isLoading: false,
        error: 'Provjera sesije nije uspjela.',
      });
    }
  },

  login: async (request) => {
    set({ isLoading: true, error: null });
    try {
      const result = await authApi.login(request);
      if (!result.csrfToken) throw new Error('Login response did not establish a cookie session');
      acceptSession(result.csrfToken);
      set({
        user: { ...result.employee, tenantId: request.tenantId, permissions: [] },
        isAuthenticated: true,
        isLoading: false,
      });
    } catch (error) {
      set({
        user: null,
        isAuthenticated: false,
        isLoading: false,
        error: 'Prijava nije uspjela. Provjerite podatke i pokušajte ponovno.',
      });
      throw error;
    }
  },

  logout: async () => {
    let error: string | null = null;
    try {
      await authApi.logout();
    } catch {
      error = 'Serverska odjava nije uspjela; lokalna sesija je zatvorena.';
    }
    try {
      await clearSessionCaches();
    } catch {
      error ??= 'Lokalni API cache nije mogao biti očišćen.';
    }
    clearSessionMemory();
    set({ user: null, isAuthenticated: false, isLoading: false, error });
  },

  clearSession: () => {
    clearSessionMemory();
    set({ user: null, isAuthenticated: false, isLoading: false });
  },
}));

setUnauthorizedHandler(() => useAuthStore.getState().clearSession());
