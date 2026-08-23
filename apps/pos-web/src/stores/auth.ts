import { create } from 'zustand';
import { apiClient } from '@/api/client';
import { config } from '@/utils/config';
import { extractErrorMessage } from '@/utils/errors';

export interface User {
  id: string; // employeeId
  employeeCode: string;
  tenantId: string;
}

interface VerifyPinResponse {
  verified: boolean;
  employeeId?: string;
  accessToken?: string;
  expiresIn?: number;
}

interface AuthState {
  user: User | null;
  isAuthenticated: boolean;
  isLoading: boolean;
  error: string | null;
  loginWithPin: (employeeCode: string, pin: string) => Promise<void>;
  logout: () => void;
  checkAuth: () => Promise<void>;
  clearError: () => void;
}

const TOKEN_KEY = 'auth_token';
const EMPLOYEE_KEY = 'auth_employee';
const EXPIRES_KEY = 'auth_expires_at';

function persistSession(token: string, user: User, expiresIn?: number) {
  localStorage.setItem(TOKEN_KEY, token);
  localStorage.setItem(EMPLOYEE_KEY, JSON.stringify(user));
  if (expiresIn) {
    localStorage.setItem(EXPIRES_KEY, String(Date.now() + expiresIn * 1000));
  } else {
    localStorage.removeItem(EXPIRES_KEY);
  }
}

function clearSession() {
  localStorage.removeItem(TOKEN_KEY);
  localStorage.removeItem(EMPLOYEE_KEY);
  localStorage.removeItem(EXPIRES_KEY);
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

      if (!response.verified || !response.accessToken || !response.employeeId) {
        const message = 'Pogrešna šifra zaposlenog ili PIN.';
        set({ isLoading: false, error: message, isAuthenticated: false, user: null });
        throw new Error(message);
      }

      const user: User = { id: response.employeeId, employeeCode, tenantId };
      persistSession(response.accessToken, user, response.expiresIn);
      set({ user, isAuthenticated: true, isLoading: false, error: null });
    } catch (err) {
      const message = extractErrorMessage(err, 'Prijava nije uspela. Pokušajte ponovo.');
      set({ isLoading: false, error: message, isAuthenticated: false, user: null });
      throw err instanceof Error ? err : new Error(message);
    }
  },

  logout: () => {
    clearSession();
    set({ user: null, isAuthenticated: false, error: null });
  },

  checkAuth: async () => {
    const token = localStorage.getItem(TOKEN_KEY);
    const rawUser = localStorage.getItem(EMPLOYEE_KEY);
    const expiresAt = localStorage.getItem(EXPIRES_KEY);

    if (!token || !rawUser) {
      clearSession();
      set({ user: null, isAuthenticated: false, isLoading: false });
      return;
    }

    if (expiresAt && Date.now() >= Number(expiresAt)) {
      clearSession();
      set({
        user: null,
        isAuthenticated: false,
        isLoading: false,
        error: 'Sesija je istekla. Prijavite se ponovo.',
      });
      return;
    }

    try {
      const user = JSON.parse(rawUser) as User;
      set({ user, isAuthenticated: true, isLoading: false });
    } catch {
      clearSession();
      set({ user: null, isAuthenticated: false, isLoading: false });
    }
  },

  clearError: () => set({ error: null }),
}));
