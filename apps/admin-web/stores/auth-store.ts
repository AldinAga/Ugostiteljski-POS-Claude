import { create } from 'zustand';
import { apiClient } from '@/api/client';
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

/** Only well-formed {id, name} entries; anything else from the wire is dropped. */
function parseTenantChoices(raw: unknown): Array<{ id: string; name: string }> {
  if (!Array.isArray(raw)) return [];
  return raw.flatMap((t) =>
    typeof t?.id === 'string' && typeof t?.name === 'string' ? [{ id: t.id, name: t.name }] : []
  );
}

/** POST /auth/login answered 409: these restaurants all accept the password; pick one. */
export class TenantChoiceRequiredError extends Error {
  constructor(readonly tenants: Array<{ id: string; name: string }>) {
    super('Izaberite restoran.');
    this.name = 'TenantChoiceRequiredError';
  }
}

interface AuthState {
  user: User | null;
  isAuthenticated: boolean;
  isLoading: boolean;
  error: string | null;
  hasBootstrapped: boolean;
  permissionsLoaded: boolean;
  permissionsError: string | null;
  /** tenantId only after the user picked a restaurant from a TenantChoiceRequiredError. */
  login: (
    email: string,
    password: string,
    turnstileToken?: string,
    tenantId?: string
  ) => Promise<void>;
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

  login: async (email: string, password: string, turnstileToken?: string, tenantId?: string) => {
    set({ isLoading: true, error: null });
    try {
      const response = await apiClient.post<LoginResponse>('/auth/login', {
        // No tenant unless the user chose one: the server finds the restaurant from the
        // credentials. A build-time default pinned every real restaurant to the demo tenant.
        ...(tenantId ? { tenantId } : {}),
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
      const choice = error as { status?: number; code?: string; tenants?: unknown };
      if (choice?.status === 409 && choice.code === 'tenant_choice_required') {
        // Not a failure: the password opens several restaurants and the user must pick one.
        const tenants = parseTenantChoices(choice.tenants);
        // An empty list leaves nothing to choose from: that is an ordinary failed login.
        if (tenants.length > 0) {
          set({ ...emptySessionState, isLoading: false, error: null, hasBootstrapped: true });
          throw new TenantChoiceRequiredError(tenants);
        }
      }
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
