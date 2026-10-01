import { create } from 'zustand';
import { apiClient } from '@/api/client';
import { config } from '@/utils/config';
import { extractErrorMessage } from '@/utils/errors';
import {
  acceptSession,
  bootstrapSession,
  clearSessionMemory,
  setUnauthorizedHandler,
} from '@/utils/sessionAuth';
import { clearEmployeeAssertion, setEmployeeAssertion } from '@/utils/employeeAssertion';

export interface User {
  id: string;
  tenantId: string;
  firstName?: string;
  lastName?: string;
  email?: string;
  employeeCode?: string;
  permissions?: string[];
}

interface VerifyPinResponse {
  verified: boolean;
  employeeId?: string;
  accessToken?: string;
  expiresIn?: number;
  csrfToken?: string;
}

interface AuthState {
  user: User | null;
  isAuthenticated: boolean;
  isLoading: boolean;
  error: string | null;
  loginWithPin: (employeeCode: string, pin: string) => Promise<void>;
  logout: () => Promise<void>;
  checkAuth: () => Promise<void>;
  clearError: () => void;
}

interface GatewayAssertionResponse {
  assertion?: string;
  expiresAt?: string;
}

/**
 * Fetches the signed employee assertion the Site Gateway requires for voids. Best effort, and
 * fail closed: any failure leaves NO assertion (never the previous user's), so the gateway
 * refuses voids with a 403 the till can show, while ordinary sales keep working.
 */
async function loadEmployeeAssertion(): Promise<void> {
  clearEmployeeAssertion();
  try {
    const res = await apiClient.post<GatewayAssertionResponse>('/auth/gateway-assertion');
    if (res?.assertion) setEmployeeAssertion(res.assertion);
  } catch {
    // Left cleared on purpose (see above).
  }
}

// One-time migration cleanup: old bundles stored bearer credentials here.
if (typeof localStorage !== 'undefined') {
  localStorage.removeItem('auth_token');
  localStorage.removeItem('auth_employee');
  localStorage.removeItem('auth_expires_at');
}

export const useAuthStore = create<AuthState>((set) => ({
  user: null,
  isAuthenticated: false,
  isLoading: true,
  error: null,

  loginWithPin: async (employeeCode: string, pin: string) => {
    set({ isLoading: true, error: null });
    const tenantId = config.tenant.defaultTenantId;
    if (!tenantId) {
      const message =
        'Terminal nije podešen: nedostaje VITE_DEFAULT_TENANT_ID. Obratite se administratoru.';
      set({ isLoading: false, error: message });
      throw new Error(message);
    }

    try {
      const response = await apiClient.post<VerifyPinResponse>('/employees/verify-pin', {
        tenantId,
        employeeCode,
        pin,
      });
      if (!response.verified || !response.employeeId || !response.csrfToken) {
        const message = 'Pogrešna šifra zaposlenog ili PIN.';
        set({ isLoading: false, error: message, isAuthenticated: false, user: null });
        throw new Error(message);
      }

      acceptSession(response.csrfToken);
      // verify-pin answers identity only. The effective permissions come from the same
      // /auth/me probe a page reload uses, so the till can hide what this user may not do
      // (payment voids need payments.void). Best effort: a failed lookup leaves the list
      // undefined, which every check treats as "not allowed".
      let permissions: string[] | undefined;
      try {
        permissions = (await bootstrapSession())?.permissions;
      } catch {
        permissions = undefined;
      }
      await loadEmployeeAssertion();
      set({
        user: { id: response.employeeId, employeeCode, tenantId, permissions },
        isAuthenticated: true,
        isLoading: false,
        error: null,
      });
    } catch (err) {
      const message = extractErrorMessage(err, 'Prijava nije uspela. Pokušajte ponovo.');
      set({ isLoading: false, error: message, isAuthenticated: false, user: null });
      throw err instanceof Error ? err : new Error(message);
    }
  },

  logout: async () => {
    let error: string | null = null;
    try {
      await apiClient.post<void>('/auth/logout');
    } catch (err) {
      error = extractErrorMessage(
        err,
        'Serverska odjava nije uspela; lokalna sesija je zatvorena.'
      );
    }
    clearSessionMemory();
    clearEmployeeAssertion();
    set({ user: null, isAuthenticated: false, isLoading: false, error });
  },

  checkAuth: async () => {
    set({ isLoading: true });
    try {
      const session = await bootstrapSession();
      if (!session) {
        clearEmployeeAssertion();
        set({ user: null, isAuthenticated: false, isLoading: false });
        return;
      }
      await loadEmployeeAssertion();
      set({
        user: {
          id: session.id,
          tenantId: session.tenantId,
          firstName: session.firstName,
          lastName: session.lastName,
          email: session.email,
          permissions: session.permissions,
        },
        isAuthenticated: true,
        isLoading: false,
        error: null,
      });
    } catch (err) {
      set({
        user: null,
        isAuthenticated: false,
        isLoading: false,
        error: extractErrorMessage(err, 'Sesiju nije moguće proveriti.'),
      });
    }
  },

  clearError: () => set({ error: null }),
}));

setUnauthorizedHandler(() => {
  clearEmployeeAssertion();
  useAuthStore.setState({ user: null, isAuthenticated: false, isLoading: false });
});
