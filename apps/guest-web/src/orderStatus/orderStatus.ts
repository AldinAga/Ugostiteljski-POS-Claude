import { create } from 'zustand';
import axios from 'axios';
import { apiClient } from '@/api/client';
import { isServiceUnavailable } from '@/api/unavailable';
import { useSessionStore } from '@/stores/session';
import { clearLastOrder } from '@/stores/lastOrder';
import { isRateLimited, retryAfterMs } from '@/api/rateLimit';

/** Guest-visible order progress. User-facing text lives in the i18n catalog (`orderStatus.*`). */
export type OrderStep = 'received' | 'preparing' | 'ready';
export type OrderProgress = OrderStep | 'cancelled';

export const STEPS: OrderStep[] = ['received', 'preparing', 'ready'];

export const stepLabelKey = (s: OrderStep) => `orderStatus.step.${s}` as const;
export const announceKey = (s: OrderProgress) => `orderStatus.announce.${s}` as const;

/** Subset of cloud-api's GET /guest/orders/:id/status this app reads. */
export interface GuestOrderStatusResponse {
  orderId: string;
  orderStatus: string;
  /** Number of order lines per order_items.status. */
  itemCounts: Record<string, number>;
}

export interface Progress {
  step: OrderProgress | null;
  finished: boolean;
}

/**
 * Maps what the server knows onto the three steps. KDS only moves order_items.status
 * (orders.status stays `sent`), so the step comes from the lines:
 *  - lines "in play" are sent / preparing / ready; served, voided and cancelled lines are
 *    ignored, because a second submit continues the same bill and round-1 lines that were
 *    already served must not hide that round 2 is still cooking;
 *  - all in-play lines ready -> ready; any preparing or any ready (but not all) -> preparing;
 *    otherwise received. `ready` is not final: a KDS recall moves a line back to preparing.
 *  - nothing in play and something served -> finished (as "ready").
 *  - nothing sent yet -> no step at all; we never invent one.
 */
export function deriveProgress(r: GuestOrderStatusResponse): Progress {
  if (r.orderStatus === 'cancelled' || r.orderStatus === 'voided') {
    return { step: 'cancelled', finished: true };
  }
  // A reply without itemCounts must read as "nothing sent", not throw and look like a lost connection.
  const n = (status: string) => r.itemCounts?.[status] ?? 0;
  const sent = n('sent');
  const preparing = n('preparing');
  const ready = n('ready');
  const active = sent + preparing + ready;
  const closed = r.orderStatus === 'closed';

  if (active === 0) {
    if (n('served') > 0) return { step: 'ready', finished: true };
    // Every line was voided/cancelled: the guest must be told, and polling must stop.
    // A pending line (void then replace) is still coming: not cancelled, keep polling.
    if (n('voided') + n('cancelled') > 0 && n('pending') === 0)
      return { step: 'cancelled', finished: true };
    return { step: null, finished: closed };
  }
  const step: OrderStep =
    ready === active ? 'ready' : preparing > 0 || ready > 0 ? 'preparing' : 'received';
  return { step, finished: closed };
}

interface OrderStatusState {
  step: OrderProgress | null;
  finished: boolean;
  /** The server refuses status too (module off / licence lapsed): say so once, stop polling. */
  unavailable: boolean;
  /** Polls in a row that got no answer (offline, timeout, 5xx); 0 after any good answer. */
  failedPolls: number;
  /** Any good answer received for the order being tracked. */
  answered: boolean;
  /**
   * The order whose very first good answer already said finished (a leftover, see refresh). Holds
   * the order id, not a flag, so it can never be mistaken for a later order's state.
   */
  leftoverOrderId: string | null;
  /** Bumped by reset() so an answer to an older poll cannot land on a newer order. */
  epoch: number;
  /** Set by a 429: the polling loop waits at least this long before the next ask. */
  backoffMs: number;
  refresh: (orderId: string) => Promise<void>;
  reset: () => void;
}

function httpStatus(err: unknown): number | undefined {
  return axios.isAxiosError(err) ? err.response?.status : undefined;
}

export const useOrderStatusStore = create<OrderStatusState>((set, get) => ({
  step: null,
  finished: false,
  unavailable: false,
  failedPolls: 0,
  answered: false,
  leftoverOrderId: null,
  epoch: 0,
  backoffMs: 0,

  refresh: async (orderId) => {
    const epoch = get().epoch;
    try {
      const response = await apiClient.get<GuestOrderStatusResponse>(
        `/guest/orders/${orderId}/status`
      );
      if (get().epoch !== epoch) return;
      const progress = deriveProgress(response);
      // A finished order is not worth restoring after a reload or a re-scan.
      if (progress.finished) clearLastOrder();
      // The first answer for this tracked order already says finished: it is a leftover (a scan of
      // the same table in this tab after the order closed), not something to show as current.
      set({
        ...progress,
        failedPolls: 0,
        backoffMs: 0,
        answered: true,
        // A cancelled order is shown to the guest with its message, never dropped silently.
        leftoverOrderId:
          !get().answered && progress.finished && progress.step !== 'cancelled' ? orderId : null,
      });
    } catch (err) {
      if (get().epoch !== epoch) return;
      const code = httpStatus(err);
      // Rate limited: not a lost connection, so no stale warning; just wait as told and ask again.
      if (isRateLimited(err)) {
        set({ backoffMs: retryAfterMs(err) });
        return;
      }
      if (code === 401) {
        useSessionStore.getState().clearSession();
        set({ finished: true, failedPolls: 0 });
      } else if (isServiceUnavailable(err)) {
        set({ unavailable: true, finished: true, failedPolls: 0 });
      } else if (code === 404) {
        // Not this table's order (or gone): nothing honest to show, and nothing to retry.
        clearLastOrder();
        set({ step: null, finished: true, failedPolls: 0 });
      }
      // The three branches above are answers from the server and polling stops, so the failure
      // count restarts: a stale note must not outlive them.
      // Anything else (offline, timeout, 5xx): keep the last known step; the next poll retries.
      // Counted so the page can say the step may be out of date instead of looking live.
      else set({ failedPolls: get().failedPolls + 1 });
    }
  },

  reset: () =>
    set({
      step: null,
      finished: false,
      unavailable: false,
      failedPolls: 0,
      backoffMs: 0,
      answered: false,
      leftoverOrderId: null,
      epoch: get().epoch + 1,
    }),
}));

export const ORDER_STATUS_POLL_MS = 10_000;
/** Failed polls in a row (about 30 s) before the guest is told the step may be out of date. */
export const STALE_AFTER_FAILED_POLLS = 3;

/**
 * Polls until the order is finished; the returned function stops it (guest left the page).
 * Guests have no WebSocket, same as guestRequests.
 */
export function startOrderStatusPolling(
  orderId: string,
  intervalMs: number = ORDER_STATUS_POLL_MS
): () => void {
  let stopped = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const tick = async () => {
    await useOrderStatusStore.getState().refresh(orderId);
    if (stopped || useOrderStatusStore.getState().finished) return;
    timer = setTimeout(
      () => void tick(),
      Math.max(intervalMs, useOrderStatusStore.getState().backoffMs)
    );
  };
  void tick();
  return () => {
    stopped = true;
    if (timer) clearTimeout(timer);
  };
}
