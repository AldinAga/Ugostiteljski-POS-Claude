import { create } from 'zustand';
import { centralApiClient } from '@/api/client';
import {
  acceptSession,
  bootstrapSession,
  clearSessionMemory,
  markSessionUnauthenticated,
  notifyUnauthorized,
  type CentralAdminRole,
  type CentralSessionUser,
} from '@/utils/sessionAuth';

export interface CentralAdminUser {
  id: string;
  email: string;
  name: string;
  role: CentralAdminRole;
}

export type LoginOutcome = { mfaRequired: true } | { mfaRequired: false };

interface AuthState {
  user: CentralAdminUser | null;
  isAuthenticated: boolean;
  isLoading: boolean;
  hasBootstrapped: boolean;
  error: string | null;
  pendingMfaToken: string | null;
  pendingMfaEmail: string | null;
  bootstrap: () => Promise<void>;
  login: (email: string, password: string, turnstileToken?: string) => Promise<LoginOutcome>;
  verifyMfa: (code: string) => Promise<void>;
  cancelMfa: () => void;
  logout: () => Promise<void>;
  clearSession: () => void;
  hasRole: (role: CentralAdminRole) => boolean;
}

function toUser(session: CentralSessionUser): CentralAdminUser {
  return {
    id: session.id,
    email: session.email,
    name: session.displayName ?? session.email,
    role: session.role,
  };
}

const emptySessionState = {
  user: null,
  isAuthenticated: false,
} as const;

// One-time migration cleanup for the former Zustand-persisted bearer token.
if (typeof localStorage !== 'undefined') {
  localStorage.removeItem('central-auth-storage');
}

export const useAuthStore = create<AuthState>()((set, get) => ({
  ...emptySessionState,
  isLoading: true,
  hasBootstrapped: false,
  error: null,
  pendingMfaToken: null,
  pendingMfaEmail: null,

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
        error: null,
      });
    } catch (error) {
      set({
        ...emptySessionState,
        isLoading: false,
        hasBootstrapped: true,
        error: error instanceof Error ? error.message : 'Nije moguće provjeriti sesiju.',
      });
    }
  },

  login: async (
    email: string,
    password: string,
    turnstileToken?: string
  ): Promise<LoginOutcome> => {
    set({ isLoading: true, error: null });
    try {
      const result = await centralApiClient.login(email, password, turnstileToken);
      if (result.mfaRequired) {
        set({
          ...emptySessionState,
          isLoading: false,
          pendingMfaToken: result.pendingToken,
          pendingMfaEmail: email,
        });
        return { mfaRequired: true };
      }

      // The central field remains `token`, but browser code intentionally never reads it.
      acceptSession(result.csrfToken);
      const session = await bootstrapSession();
      if (!session) throw new Error('Prijava nije uspostavila valjanu centralnu sesiju.');
      set({
        user: toUser(session),
        isAuthenticated: true,
        isLoading: false,
        hasBootstrapped: true,
        error: null,
        pendingMfaToken: null,
        pendingMfaEmail: null,
      });
      return { mfaRequired: false };
    } catch (error) {
      clearSessionMemory();
      const message = error instanceof Error ? error.message : 'Prijava nije uspjela.';
      set({
        ...emptySessionState,
        isLoading: false,
        hasBootstrapped: true,
        error: message,
        pendingMfaToken: null,
        pendingMfaEmail: null,
      });
      throw error instanceof Error ? error : new Error(message);
    }
  },

  verifyMfa: async (code: string) => {
    const { pendingMfaToken } = get();
    if (!pendingMfaToken) throw new Error('No MFA verification in progress');

    set({ isLoading: true, error: null });
    try {
      const result = await centralApiClient.verifyMfa(pendingMfaToken, code);
      acceptSession(result.csrfToken);
      const session = await bootstrapSession();
      if (!session) throw new Error('MFA potvrda nije uspostavila valjanu centralnu sesiju.');
      set({
        user: toUser(session),
        isAuthenticated: true,
        isLoading: false,
        hasBootstrapped: true,
        error: null,
        pendingMfaToken: null,
        pendingMfaEmail: null,
      });
    } catch (error) {
      clearSessionMemory();
      set({
        ...emptySessionState,
        isLoading: false,
        error: error instanceof Error ? error.message : 'MFA potvrda nije uspjela.',
      });
      throw error;
    }
  },

  cancelMfa: () => set({ pendingMfaToken: null, pendingMfaEmail: null }),

  logout: async () => {
    let logoutError: string | null = null;
    try {
      await centralApiClient.post<void>('/auth/logout', undefined);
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
      pendingMfaToken: null,
      pendingMfaEmail: null,
    });
    notifyUnauthorized();
  },

  clearSession: () => {
    markSessionUnauthenticated();
    set({
      ...emptySessionState,
      isLoading: false,
      hasBootstrapped: true,
      pendingMfaToken: null,
      pendingMfaEmail: null,
    });
  },

  hasRole: (role) => get().user?.role === role,
}));
