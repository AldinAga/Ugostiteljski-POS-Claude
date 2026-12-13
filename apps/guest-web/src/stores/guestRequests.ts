import { create } from 'zustand';
import axios from 'axios';
import { apiClient } from '@/api/client';
import { useSessionStore } from '@/stores/session';
import { t } from '@/i18n';

export type GuestRequestType = 'call_waiter' | 'request_bill';
export type ButtonPhase = 'idle' | 'sending' | 'open' | 'acknowledged';

/** Subset of cloud-api's GuestRequestView this app reads (dates arrive as ISO strings). */
export interface GuestRequestRow {
  id: string;
  type: GuestRequestType;
  status: 'open' | 'acknowledged';
  createdAt: string;
  acknowledgedAt: string | null;
}


interface GuestRequestState {
  latest: Partial<Record<GuestRequestType, GuestRequestRow>>;
  sending: Partial<Record<GuestRequestType, boolean>>;
  errors: Partial<Record<GuestRequestType, string>>;
  send: (type: GuestRequestType) => Promise<void>;
  refresh: () => Promise<void>;
  reset: () => void;
}

function isUnauthorized(err: unknown): boolean {
  return axios.isAxiosError(err) && err.response?.status === 401;
}

export const useGuestRequestStore = create<GuestRequestState>((set, get) => ({
  latest: {},
  sending: {},
  errors: {},

  send: async (type) => {
    if (get().sending[type]) return;
    set({
      sending: { ...get().sending, [type]: true },
      errors: { ...get().errors, [type]: undefined },
    });
    try {
      const row = await apiClient.post<GuestRequestRow>('/guest/requests', { type });
      set({ latest: { ...get().latest, [type]: row } });
    } catch (err) {
      // An expired session goes back through the same re-scan screen as every other guest
      // call (MenuPage redirects to "/" once the session is gone). Anything else, whether
      // offline, a timeout or a 5xx, is retryable from the same button.
      if (isUnauthorized(err)) useSessionStore.getState().clearSession();
      else set({ errors: { ...get().errors, [type]: t('request.error') } });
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
      set({ latest });
    } catch (err) {
      // A missed poll must not flip "pozvan" back to idle; the next one retries.
      if (isUnauthorized(err)) useSessionStore.getState().clearSession();
    }
  },

  reset: () => set({ latest: {}, sending: {}, errors: {} }),
}));

export function phaseOf(
  state: Pick<GuestRequestState, 'latest' | 'sending'>,
  type: GuestRequestType
): ButtonPhase {
  if (state.sending[type]) return 'sending';
  const row = state.latest[type];
  if (!row) return 'idle';
  return row.status === 'open' ? 'open' : 'acknowledged';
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
