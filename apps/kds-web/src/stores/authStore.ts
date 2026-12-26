import { create } from 'zustand';
import { authApi, type LoginRequest } from '@/api/endpoints';
import { clearBoardCaches } from '@/utils/clearBoardCaches';
import { servedByGateway } from '@/utils/gatewayMode';
import { hasUsablePairing } from '@/stores/pairingStore';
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

export interface TenantChoice {
  id: string;
  name: string;
}

/** POST /auth/login answered 409: the password opens several restaurants; the user picks one. */
export class TenantChoiceRequiredError extends Error {
  constructor(readonly tenants: TenantChoice[]) {
    super('Izaberite restoran.');
    this.name = 'TenantChoiceRequiredError';
  }
}

function parseTenantChoices(raw: unknown): TenantChoice[] {
  if (!Array.isArray(raw)) return [];
  return raw.flatMap((t) =>
    typeof t?.id === 'string' && typeof t?.name === 'string' ? [{ id: t.id, name: t.name }] : []
  );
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
  /** Gateway mode: the code was just accepted, so the screen is now "signed in". */
  markPaired: () => void;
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
    if (servedByGateway()) {
      // No staff session behind the gateway: a paired screen IS the session, and there is no
      // /auth/me to ask (the cloud would answer a terminal 401 and clear it again).
      set({ user: null, isAuthenticated: hasUsablePairing(), isLoading: false, error: null });
      return;
    }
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
    // Not isLoading: AuthProvider swaps the whole app for a spinner while it is set, which
    // would unmount the login page and lose its "Izaberite restoran" step.
    set({ error: null });
    try {
      const result = await authApi.login(request);
      if (!result.csrfToken) throw new Error('Login response did not establish a cookie session');
      acceptSession(result.csrfToken);
      // The restaurant is not known to the client any more (the server resolves it from the
      // credentials), so identity and tenant come from the same /auth/me probe a reload uses.
      const session = await bootstrapSession();
      if (!session) throw new Error('Login did not establish a valid session');
      set({ user: toAuthUser(session), isAuthenticated: true, isLoading: false });
    } catch (error) {
      const response = (error as { response?: { status?: number; data?: unknown } })?.response;
      const data = response?.data as { code?: string; tenants?: unknown } | undefined;
      if (response?.status === 409 && data?.code === 'tenant_choice_required') {
        const tenants = parseTenantChoices(data.tenants);
        // An empty list gives the user nothing to choose: an ordinary failure, not a step.
        if (tenants.length > 0) {
          clearSessionMemory();
          set({ user: null, isAuthenticated: false, isLoading: false, error: null });
          throw new TenantChoiceRequiredError(tenants);
        }
      }
      // The cookie may already be set and a CSRF token accepted: forget both so a half-finished
      // login cannot leave the client believing it has a session.
      clearSessionMemory();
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
    clearBoardCaches();
    set({ user: null, isAuthenticated: false, isLoading: false, error });
  },

  markPaired: () => set({ isAuthenticated: true, isLoading: false, error: null }),

  clearSession: () => {
    clearSessionMemory();
    clearBoardCaches();
    set({ user: null, isAuthenticated: false, isLoading: false });
  },
}));

setUnauthorizedHandler(() => useAuthStore.getState().clearSession());
