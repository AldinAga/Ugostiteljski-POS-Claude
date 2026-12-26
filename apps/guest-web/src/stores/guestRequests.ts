import { create } from 'zustand';
import axios from 'axios';
import { apiClient } from '@/api/client';
import { useSessionStore } from '@/stores/session';
import { isServiceUnavailable } from '@/api/unavailable';
import { retryAfterHeaderMs } from '@/api/rateLimit';
import { t, type MessageKey } from '@/i18n';

export type GuestRequestType = 'call_waiter' | 'request_bill';
export type ButtonPhase = 'idle' | 'sending' | 'open' | 'acknowledged';

/** Subset of cloud-api's GuestRequestView this app reads (dates arrive as ISO strings). */
export interface GuestRequestRow {
  id: string;
  type: GuestRequestType;
  status: 'open' | 'acknowledged' | 'closed';
  createdAt: string;
  acknowledgedAt: string | null;
  closedAt?: string | null;
  closedReason?: 'done' | 'bill_paid' | 'expired' | null;
}

interface GuestRequestState {
  latest: Partial<Record<GuestRequestType, GuestRequestRow>>;
  sending: Partial<Record<GuestRequestType, boolean>>;
  errors: Partial<Record<GuestRequestType, string>>;
  /** Same errors as keys, so the bar re-translates them after a language switch. */
  errorKeys: Partial<Record<GuestRequestType, MessageKey>>;
  /** Epoch ms until which the server refuses a new request of this type (429 cooldown). */
  cooldownUntil: Partial<Record<GuestRequestType, number>>;
  send: (type: GuestRequestType) => Promise<void>;
  refresh: () => Promise<void>;
  reset: () => void;
}

function isUnauthorized(err: unknown): boolean {
  return axios.isAxiosError(err) && err.response?.status === 401;
}

const DEFAULT_COOLDOWN_S = 60;

function cooldownSeconds(err: unknown): number {
  const data = axios.isAxiosError(err)
    ? (err.response?.data as { retryAfterSeconds?: unknown })
    : null;
  const s = data?.retryAfterSeconds;
  if (typeof s === 'number' && s > 0) return s;
  // The throttle guard (no body field) sends only the Retry-After header.
  const ms = retryAfterHeaderMs(err);
  return ms ? ms / 1000 : DEFAULT_COOLDOWN_S;
}

/** No response at all (or the browser says offline) means the request never reached the server. */
function isOffline(err: unknown): boolean {
  if (typeof navigator !== 'undefined' && navigator.onLine === false) return true;
  return axios.isAxiosError(err) && !err.response && err.code === 'ERR_NETWORK';
}

export const useGuestRequestStore = create<GuestRequestState>((set, get) => ({
  latest: {},
  sending: {},
  errors: {},
  errorKeys: {},
  cooldownUntil: {},

  send: async (type) => {
    if (get().sending[type]) return;
    set({
      sending: { ...get().sending, [type]: true },
      errors: { ...get().errors, [type]: undefined },
      errorKeys: { ...get().errorKeys, [type]: undefined },
    });
    try {
      const row = await apiClient.post<GuestRequestRow>('/guest/requests', { type });
      set({ latest: { ...get().latest, [type]: row } });
    } catch (err) {
      // An expired session goes back through the same re-scan screen as every other guest
      // call (MenuPage redirects to "/" once the session is gone). Anything else, whether
      // offline, a timeout or a 5xx, is retryable from the same button.
      if (isUnauthorized(err)) useSessionStore.getState().clearSession();
      else if (axios.isAxiosError(err) && err.response?.status === 429) {
        set({
          cooldownUntil: {
            ...get().cooldownUntil,
            [type]: Date.now() + cooldownSeconds(err) * 1000,
          },
        });
      } else {
        // No background retry: the guest's tap is the only trigger, so a call can't fire later.
        // Licence locked or module off: say plainly the call is not available, not "try again".
        const key = isOffline(err)
          ? 'request.offline'
          : isServiceUnavailable(err)
            ? type === 'request_bill'
              ? 'unavailable.requestBill'
              : 'unavailable.callWaiter'
            : 'request.error';
        set({
          errors: { ...get().errors, [type]: t(key) },
          errorKeys: { ...get().errorKeys, [type]: key },
        });
      }
    } finally {
      set({ sending: { ...get().sending, [type]: false } });
    }
  },

  refresh: async () => {
    try {
      // Server orders newest first, so the first row of each type is the current one.
      const rows = await apiClient.get<GuestRequestRow[]>('/guest/requests');
      const latest: Partial<Record<GuestRequestType, GuestRequestRow>> = {};
      for (const row of rows) if (!latest[row.type]) latest[row.type] = row;
      // Tell the guest once when a request they were waiting on gets closed.
      const errors = { ...get().errors };
      const errorKeys = { ...get().errorKeys };
      for (const type of Object.keys(latest) as GuestRequestType[]) {
        const prev = get().latest[type]?.status;
        if (latest[type]?.status === 'closed' && (prev === 'open' || prev === 'acknowledged')) {
          errors[type] = t('request.closed');
          errorKeys[type] = 'request.closed';
        }
      }
      set({ latest, errors, errorKeys });
    } catch (err) {
      // A missed poll must not flip "pozvan" back to idle; the next one retries.
      if (isUnauthorized(err)) useSessionStore.getState().clearSession();
    }
  },

  reset: () => set({ latest: {}, sending: {}, errors: {}, errorKeys: {}, cooldownUntil: {} }),
}));

export function phaseOf(
  state: Pick<GuestRequestState, 'latest' | 'sending'>,
  type: GuestRequestType
): ButtonPhase {
  if (state.sending[type]) return 'sending';
  const row = state.latest[type];
  if (!row || row.status === 'closed') return 'idle';
  return row.status === 'open' ? 'open' : 'acknowledged';
}

/** Open or acknowledged: the only states in which the server can still close it under the guest. */
export function hasLiveRequest(state: Pick<GuestRequestState, 'latest'>): boolean {
  return Object.values(state.latest).some(
    (r) => r?.status === 'open' || r?.status === 'acknowledged'
  );
}

export function hasOpenRequest(state: Pick<GuestRequestState, 'latest'>): boolean {
  return Object.values(state.latest).some((row) => row?.status === 'open');
}

export function buttonLabel(type: GuestRequestType, phase: ButtonPhase): string {
  if (phase === 'sending') return t('request.sending');
  if (phase === 'open') {
    return type === 'call_waiter' ? t('request.waiterCalled') : t('request.billRequested');
  }
  if (phase === 'acknowledged') return t('request.waiterComing');
  return type === 'call_waiter' ? t('request.callWaiter') : t('request.requestBill');
}
