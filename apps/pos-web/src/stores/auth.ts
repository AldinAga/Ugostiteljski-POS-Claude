import { create } from 'zustand';
import { apiClient } from '@/api/client';
import { getActiveTenantId } from '@/utils/tenant';
import { extractErrorMessage } from '@/utils/errors';
import { isDevicePendingBody, isDeviceRejectionBody, REPAIR_NOTICE } from '@/utils/deviceRejected';

/**
 * A PIN login the cloud never answered: the gateway's proxy could not reach it (502/503/504 from
 * @fastify/reply-from, English). PIN login needs the cloud, so the till says so in Serbian.
 */
export const PIN_CLOUD_UNREACHABLE_MESSAGE =
  'Nema veze sa oblakom. Prijava PIN-om radi čim se internet vrati.';
/** A 401 with no code: the cloud refused the GATEWAY's credential, not this till or this PIN. */
export const PIN_GATEWAY_NOT_LINKED_MESSAGE =
  'Gateway nije povezan sa oblakom. Obratite se menadžeru.';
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
  /**
   * On a paired terminal the PIN alone identifies the cashier (the cloud resolves it within the
   * terminal's restaurant), so the gateway-origin login passes just the PIN. The two-argument form
   * is the old code + PIN login, kept for builds that are not served by the gateway.
   */
  loginWithPin(pin: string): Promise<void>;
  loginWithPin(employeeCode: string, pin: string): Promise<void>;
  logout: () => Promise<void>;
  checkAuth: () => Promise<void>;
  clearError: () => void;
}

interface GatewayAssertionResponse {
  assertion?: string;
  expiresAt?: string;
}

/**
 * Fetches the signed employee assertion the Site Gateway requires for voids.
 *
 * On LOGIN (`keepCurrent: false`) whatever the till held is dropped first: it may be the previous
 * user's, and failing closed (no assertion -> the gateway refuses voids with a 403) beats voiding
 * as someone else. On a REFRESH (`keepCurrent: true`) the current assertion is the same user's and
 * still valid, so it is kept until a new one arrives -- a refresh during a WAN outage must not take
 * voids away early. Either way a failure is retried with backoff, and at once when the browser
 * reports it is back online.
 */
async function loadEmployeeAssertion(options: { keepCurrent: boolean }): Promise<void> {
  if (!options.keepCurrent) dropEmployeeAssertion();
  try {
    const res = await apiClient.post<GatewayAssertionResponse>('/auth/gateway-assertion');
    if (!res?.assertion) throw new Error('No assertion in the response');
    setEmployeeAssertion(res.assertion);
    assertionFailures = 0;
    scheduleAssertionRefresh(res.expiresAt);
  } catch {
    scheduleAssertionRetry();
  }
}

/** Re-fetch this long before expiry, so a shift longer than the assertion never hits a 403. */
const ASSERTION_REFRESH_LEAD_MS = 10 * 60_000;
/** Floor between refreshes, so a bad expiresAt cannot spin a tight loop. */
const ASSERTION_REFRESH_MIN_MS = 60_000;
/** Retry backoff after a failed fetch: 1, 2, 4, 8 minutes, then every 10. */
const ASSERTION_RETRY_BASE_MS = 60_000;
const ASSERTION_RETRY_MAX_MS = 10 * 60_000;
let assertionRefreshTimer: ReturnType<typeof setTimeout> | null = null;
let assertionFailures = 0;
/** True while the last fetch failed and a retry is pending (what `online` short-circuits). */
let assertionRetryPending = false;

function cancelAssertionRefresh(): void {
  if (assertionRefreshTimer) clearTimeout(assertionRefreshTimer);
  assertionRefreshTimer = null;
  assertionRetryPending = false;
}

function runAssertionRefresh(): void {
  cancelAssertionRefresh();
  // Only for a still-logged-in user; logout/401 cancel the timer anyway.
  if (useAuthStore.getState().isAuthenticated) void loadEmployeeAssertion({ keepCurrent: true });
}

function scheduleAssertionRefresh(expiresAt: string | undefined): void {
  cancelAssertionRefresh();
  const expires = expiresAt ? new Date(expiresAt).getTime() : NaN;
  if (Number.isNaN(expires)) return;
  const delay = Math.max(
    expires - Date.now() - ASSERTION_REFRESH_LEAD_MS,
    ASSERTION_REFRESH_MIN_MS
  );
  assertionRefreshTimer = setTimeout(runAssertionRefresh, delay);
}

function scheduleAssertionRetry(): void {
  cancelAssertionRefresh();
  const delay = Math.min(ASSERTION_RETRY_BASE_MS * 2 ** assertionFailures, ASSERTION_RETRY_MAX_MS);
  assertionFailures += 1;
  assertionRetryPending = true;
  assertionRefreshTimer = setTimeout(runAssertionRefresh, delay);
}

// Regained connectivity: a failed fetch is retried now instead of at the end of its backoff.
if (typeof window !== 'undefined') {
  window.addEventListener('online', () => {
    if (assertionRetryPending) runAssertionRefresh();
  });
}

/** Logout / session loss: no assertion, and no refresh that would mint a new one. */
function dropEmployeeAssertion(): void {
  cancelAssertionRefresh();
  assertionFailures = 0;
  clearEmployeeAssertion();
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

  loginWithPin: (async (...args: [pin: string] | [employeeCode: string, pin: string]) => {
    const pinOnly = args.length === 1;
    const employeeCode = pinOnly ? undefined : args[0];
    const pin = pinOnly ? args[0] : args[1];
    set({ isLoading: true, error: null });
    const tenantId = getActiveTenantId();
    if (!tenantId) {
      const message =
        'Terminal nije povezan sa restoranom. Zatražite odobrenje; vlasnik ga odobri u Upravljanju lokalom → Povezivanje restorana.';
      set({ isLoading: false, error: message });
      throw new Error(message);
    }

    try {
      const response = await apiClient.post<VerifyPinResponse>(
        '/employees/verify-pin',
        // Pin only: tenant and location come from the terminal the gateway proxy forwards.
        pinOnly ? { pin } : { tenantId, employeeCode, pin }
      );
      if (!response.verified || !response.employeeId || !response.csrfToken) {
        // One answer for a wrong PIN and for an employee who has no PIN lookup, so the screen
        // reveals nothing about which PINs exist.
        const message = pinOnly ? 'Pogrešan PIN.' : 'Pogrešna šifra zaposlenog ili PIN.';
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
      // A new login: never keep what the till held for whoever was here before.
      await loadEmployeeAssertion({ keepCurrent: false });
      set({
        user: { id: response.employeeId, employeeCode, tenantId, permissions },
        isAuthenticated: true,
        isLoading: false,
        error: null,
      });
    } catch (err) {
      // A locked till (429 PIN_LOCKED) carries its own Serbian message; the gateway may nest it.
      // Any other 429 is the cloud's plain request throttle, whose text is English.
      const response = (
        err as {
          response?: {
            status?: number;
            data?: { code?: unknown; message?: unknown; error?: { message?: unknown } };
          };
        }
      )?.response;
      const nested = response?.data?.error?.message;
      const status = response?.status;
      const data = response?.data;
      // A rejected or pending till carries its own code and Serbian words (handled below and by
      // the client's interceptor); everything else the proxy or the cloud says here is English.
      const ownCode = isDeviceRejectionBody(data) || isDevicePendingBody(data);
      const proxyCode = typeof data?.code === 'string' ? data.code : '';
      let message: string;
      if (
        !ownCode &&
        (status === 502 ||
          status === 503 ||
          status === 504 ||
          (status === 500 && /^(FST_REPLY_FROM_|ECONNRESET|UND_ERR_)/.test(proxyCode)))
      ) {
        message = PIN_CLOUD_UNREACHABLE_MESSAGE;
      } else if (status === 401 && !ownCode && data?.code === undefined) {
        message = PIN_GATEWAY_NOT_LINKED_MESSAGE;
      } else if (isDeviceRejectionBody(data) && typeof nested !== 'string') {
        // The cloud's TERMINAL_REFUSED carries English text; the till is sent to the code screen.
        message = REPAIR_NOTICE;
      } else if (
        response?.status === 429 &&
        response.data?.code !== 'PIN_LOCKED' &&
        typeof nested !== 'string'
      ) {
        message = 'Previše pokušaja. Sačekajte minut pa pokušajte ponovo.';
      } else if (typeof nested === 'string') {
        message = nested;
      } else {
        message = extractErrorMessage(err, 'Prijava nije uspela. Pokušajte ponovo.');
      }
      set({ isLoading: false, error: message, isAuthenticated: false, user: null });
      throw err instanceof Error ? err : new Error(message);
    }
  }) as AuthState['loginWithPin'],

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
    dropEmployeeAssertion();
    set({ user: null, isAuthenticated: false, isLoading: false, error });
  },

  checkAuth: async () => {
    set({ isLoading: true });
    try {
      const session = await bootstrapSession();
      if (!session) {
        dropEmployeeAssertion();
        set({ user: null, isAuthenticated: false, isLoading: false });
        return;
      }
      await loadEmployeeAssertion({ keepCurrent: false });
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
  dropEmployeeAssertion();
  useAuthStore.setState({ user: null, isAuthenticated: false, isLoading: false });
});
