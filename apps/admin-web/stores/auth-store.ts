import { create } from 'zustand';
import { apiClient } from '@/api/client';
import { getDefaultTenantId } from '@/lib/env';
import { hasPermission } from '@/lib/permissions';
import {
  acceptSession,
  bootstrapSession,
  clearSessionMemory,
  markSessionUnauthenticated,
  notifyUnauthorized,
  SessionBootstrapError,
  type TenantSessionUser,
} from '@/utils/sessionAuth';

export interface User {
  id: string;
  email: string;
  name: string;
  role: string;
  tenantId: string;
  permissions: string[];
}

interface LoginResponse {
  accessToken?: string;
  expiresIn: number;
  employee: {
    id: string;
    firstName: string;
    lastName: string;
    email: string;
  };
  csrfToken?: string;
}

interface AuthState {
  user: User | null;
  isAuthenticated: boolean;
  isLoading: boolean;
  error: string | null;
  hasBootstrapped: boolean;
  permissionsLoaded: boolean;
  permissionsError: string | null;
  login: (email: string, password: string, turnstileToken?: string) => Promise<void>;
  /** New restaurant owner: e-mail + one-time invite code + chosen password; signs them in. */
  activateOwner: (email: string, code: string, password: string) => Promise<void>;
  logout: () => Promise<void>;
  bootstrap: () => Promise<void>;
  clearSession: () => void;
  hasPermission: (permission: string) => boolean;
  hasRole: (role: string) => boolean;
  clearError: () => void;
}

function toUser(session: TenantSessionUser): User {
  return {
    id: session.id,
    email: session.email ?? '',
    name: `${session.firstName ?? ''} ${session.lastName ?? ''}`.trim(),
    role: '',
    tenantId: session.tenantId,
    permissions: Array.isArray(session.permissions) ? session.permissions : [],
  };
}

const emptySessionState = {
  user: null,
  isAuthenticated: false,
  permissionsLoaded: false,
  permissionsError: null,
} as const;

// One-time migration cleanup for the former Zustand-persisted bearer token.
if (typeof localStorage !== 'undefined') {
  localStorage.removeItem('auth-storage');
}

export const useAuthStore = create<AuthState>()((set, get) => ({
  ...emptySessionState,
  isLoading: true,
  error: null,
  hasBootstrapped: false,

  bootstrap: async () => {
    set({ isLoading: true, error: null });
    try {
      const session = await bootstrapSession();
      if (!session) {
        set({ ...emptySessionState, isLoading: false, hasBootstrapped: true });
        return;
      }
      set({
        user: toUser(session),
        isAuthenticated: true,
        isLoading: false,
        hasBootstrapped: true,
        permissionsLoaded: true,
        permissionsError: null,
      });
    } catch (error) {
      // Only our own typed error carries a user-facing message; anything else (a
      // network TypeError "Failed to fetch") is English browser text.
      const message =
        error instanceof SessionBootstrapError
          ? error.message
          : 'Nije moguće proveriti sesiju. Proverite internet vezu i pokušajte ponovo.';
      set({
        ...emptySessionState,
        isLoading: false,
        hasBootstrapped: true,
        error: message,
      });
    }
  },

  login: async (email: string, password: string, turnstileToken?: string) => {
    set({ isLoading: true, error: null });
    const tenantId = getDefaultTenantId();
    if (!tenantId) {
      const message =
        'Aplikacija nije podešena: nedostaje NEXT_PUBLIC_DEFAULT_TENANT_ID. Obratite se administratoru.';
      set({ ...emptySessionState, isLoading: false, error: message });
      throw new Error(message);
    }

    try {
      const response = await apiClient.post<LoginResponse>('/auth/login', {
        tenantId,
        email,
        password,
        ...(turnstileToken ? { turnstileToken } : {}),
      });
      // accessToken is intentionally ignored. Browser identity is the httpOnly cookie.
      acceptSession(response.csrfToken);
      const session = await bootstrapSession();
      if (!session) throw new Error('Prijava nije uspostavila valjanu sesiju.');
      set({
        user: toUser(session),
        isAuthenticated: true,
        isLoading: false,
        error: null,
        hasBootstrapped: true,
        permissionsLoaded: true,
        permissionsError: null,
      });
    } catch (error) {
      clearSessionMemory();
      const message =
        error instanceof Error ? error.message : 'Prijava nije uspela. Pokušajte ponovo.';
      set({ ...emptySessionState, isLoading: false, error: message, hasBootstrapped: true });
      throw error instanceof Error ? error : new Error(message);
    }
  },

  activateOwner: async (email: string, code: string, password: string) => {
    set({ isLoading: true, error: null });
    try {
      // No tenant id on purpose: the server finds the restaurant from the invite.
      const response = await apiClient.post<LoginResponse>('/auth/owner-activation', {
        email,
        code,
        password,
      });
      acceptSession(response.csrfToken);
      const session = await bootstrapSession();
      if (!session) throw new Error('Aktivacija nije uspostavila valjanu sesiju.');
      set({
        user: toUser(session),
        isAuthenticated: true,
        isLoading: false,
        error: null,
        hasBootstrapped: true,
        permissionsLoaded: true,
        permissionsError: null,
      });
    } catch (error) {
      clearSessionMemory();
      const message =
        error instanceof Error ? error.message : 'Aktivacija nije uspela. Pokušajte ponovo.';
      set({ ...emptySessionState, isLoading: false, error: message, hasBootstrapped: true });
      throw error instanceof Error ? error : new Error(message);
    }
  },

  logout: async () => {
    let logoutError: string | null = null;
    try {
      await apiClient.post<void>('/auth/logout', undefined);
    } catch (error) {
      logoutError =
        error instanceof Error
          ? `Odjava sa servera nije uspjela: ${error.message}`
          : 'Odjava sa servera nije uspjela.';
    }
    markSessionUnauthenticated();
    set({
      ...emptySessionState,
      isLoading: false,
      hasBootstrapped: true,
      error: logoutError,
    });
    notifyUnauthorized();
  },

  clearSession: () => {
    markSessionUnauthenticated();
    set({ ...emptySessionState, isLoading: false, hasBootstrapped: true });
  },

  hasPermission: (permission: string) => hasPermission(get().user?.permissions, permission),
  hasRole: (role: string) => get().user?.role === role,
  clearError: () => set({ error: null }),
}));
