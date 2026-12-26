import { create } from 'zustand';
import axios from 'axios';
import { apiClient } from '@/api/client';
import { useNotificationStore } from '@/stores/notifications';
import { playChime } from '@/utils/chime';
import { staffText } from '@/utils/staffText';

export type GuestRequestType = 'call_waiter' | 'request_bill';

/** Mirrors the cloud GuestRequestView (GET /guest-requests and the WS pushes). */
export interface GuestRequest {
  id: string;
  locationId: string;
  tableId: string;
  tableLabel: string;
  type: GuestRequestType;
  status: 'open' | 'acknowledged' | 'closed';
  createdAt: string;
  acknowledgedAt?: string | null;
}

export type AcknowledgeResult = 'acknowledged' | 'already-taken' | 'failed';

interface GuestRequestsState {
  open: Record<string, GuestRequest>;
  /** Ids already announced on this till: a request toasts once, whichever path saw it first. */
  announced: Record<string, true>;
  /** Ids known to be taken: a refresh that was in flight when they closed must not resurrect them. */
  closed: Record<string, true>;
  /** Local receive time per open id, so a snapshot older than the push does not drop it. */
  receivedAt: Record<string, number>;
  receiveCreated: (request: GuestRequest) => boolean;
  /** Taken but not yet „Gotovo“; only kept while the server has the close route. */
  taken: Record<string, GuestRequest>;
  /** Ids closed with „Gotovo“, so a late acknowledged push cannot bring them back. */
  finished: Record<string, true>;
  /** The server answered 404 to /close (feature flag off): hide „Gotovo“ for the session. */
  closeUnavailable: boolean;
  /** WS to the cloud is connected; false means only the 15 s refresh is keeping us current. */
  live: boolean;
  setLive: (live: boolean) => void;
  receiveAcknowledged: (id: string, taken?: GuestRequest) => void;
  receiveClosed: (id: string) => void;
  applySnapshot: (list: GuestRequest[], startedAt: number) => GuestRequest[];
  refresh: (locationId: string) => Promise<GuestRequest[]>;
  acknowledge: (id: string) => Promise<AcknowledgeResult>;
  close: (id: string) => Promise<CloseResult>;
  reset: () => void;
}

export type CloseResult = 'closed' | 'unavailable' | 'failed';

export function guestRequestMessage(r: Pick<GuestRequest, 'tableLabel' | 'type'>): string {
  return `${r.tableLabel} — ${requestText(r.type)}`;
}

export function requestText(type: GuestRequestType): string {
  return staffText(type === 'request_bill' ? 'requestBill' : 'callWaiter');
}

export const GUEST_REQUEST_TOAST_PREFIX = 'guest-request:';

export function guestRequestToastKey(id: string): string {
  return `${GUEST_REQUEST_TOAST_PREFIX}${id}`;
}

export function openRequestsSorted(open: Record<string, GuestRequest>): GuestRequest[] {
  return Object.values(open).sort((a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt));
}

export const useGuestRequestsStore = create<GuestRequestsState>((set, get) => ({
  open: {},
  announced: {},
  closed: {},
  receivedAt: {},
  taken: {},
  finished: {},
  closeUnavailable: false,
  live: false,
  setLive: (live) => set({ live }),

  receiveCreated: (request) => {
    const s = get();
    if (s.closed[request.id] || request.status === 'closed') return false;
    const isNew = !s.announced[request.id];
    set({
      open: { ...s.open, [request.id]: request },
      announced: { ...s.announced, [request.id]: true },
      receivedAt: { ...s.receivedAt, [request.id]: Date.now() },
    });
    return isNew;
  },

  receiveAcknowledged: (id, takenRequest) => {
    const s = get();
    const open = { ...s.open };
    delete open[id];
    const keep = takenRequest && !s.closeUnavailable && !s.finished[id];
    set({
      open,
      closed: { ...s.closed, [id]: true },
      ...(keep ? { taken: { ...s.taken, [id]: { ...takenRequest, status: 'acknowledged' } } } : {}),
    });
  },

  receiveClosed: (id) => {
    const s = get();
    const open = { ...s.open };
    const taken = { ...s.taken };
    delete open[id];
    delete taken[id];
    set({
      open,
      taken,
      closed: { ...s.closed, [id]: true },
      finished: { ...s.finished, [id]: true },
    });
  },

  /**
   * The REST list is authoritative for what was open when the request was sent,
   * with two exceptions: anything closed locally since then stays closed, and
   * anything pushed over WS after the refresh started stays open.
   */
  applySnapshot: (list, startedAt) => {
    const s = get();
    const open: Record<string, GuestRequest> = {};
    const announced = { ...s.announced };
    const receivedAt = { ...s.receivedAt };
    const fresh: GuestRequest[] = [];
    for (const r of list) {
      if (s.closed[r.id] || r.status === 'closed') continue;
      open[r.id] = r;
      if (!announced[r.id]) {
        announced[r.id] = true;
        receivedAt[r.id] = Date.now();
        fresh.push(r);
      }
    }
    const closed = { ...s.closed };
    for (const [id, r] of Object.entries(s.open)) {
      if (open[id] || s.closed[id]) continue;
      if ((s.receivedAt[id] ?? 0) >= startedAt) {
        open[id] = r;
      } else {
        // Known before the refresh started and absent from it: taken elsewhere while
        // this till missed the WS push. Close it so a late push cannot revive it,
        // and pull its toast.
        closed[id] = true;
        useNotificationStore.getState().removeToastsByKey(guestRequestToastKey(id));
      }
    }
    set({ open, announced, receivedAt, closed });
    return fresh;
  },

  refresh: async (locationId) => {
    const startedAt = Date.now();
    const list = await apiClient.get<GuestRequest[]>('/guest-requests', {
      params: { locationId, status: 'open' },
    });
    return get().applySnapshot(list, startedAt);
  },

  acknowledge: async (id) => {
    const known = get().open[id];
    try {
      await apiClient.post(`/guest-requests/${id}/acknowledge`);
      get().receiveAcknowledged(id, known);
      return 'acknowledged';
    } catch (err) {
      const status = axios.isAxiosError(err) ? err.response?.status : undefined;
      // 409: another waiter took it first, so it is taken and can still be closed here.
      // 404: it is not ours to show. Either way the badge must go. Anything else keeps
      // it so the waiter can retry.
      if (status === 409 || status === 404) {
        get().receiveAcknowledged(id, status === 409 ? known : undefined);
        return 'already-taken';
      }
      return 'failed';
    }
  },

  close: async (id) => {
    try {
      await apiClient.post(`/guest-requests/${id}/close`);
      get().receiveClosed(id);
      return 'closed';
    } catch (err) {
      const status = axios.isAxiosError(err) ? err.response?.status : undefined;
      // 409: already closed (or not acknowledged any more), nothing left to do here.
      if (status === 409) {
        get().receiveClosed(id);
        return 'closed';
      }
      // 404: the server has no close route (CALL_WAITER_V2_ENABLED off) or no such request.
      // Either way Gotovo cannot work, so stop offering it for this session.
      if (status === 404) {
        set({ closeUnavailable: true, taken: {} });
        return 'unavailable';
      }
      return 'failed';
    }
  },

  reset: () =>
    set({
      open: {},
      announced: {},
      closed: {},
      receivedAt: {},
      taken: {},
      finished: {},
      live: false,
    }),
}));

/**
 * Toast only, no chime -- used when a caller wants one chime for a whole batch of
 * requests instead of one per request (see useGuestRequestsRefresh). The toast's
 * action is the confirm step.
 */
export function addGuestRequestToast(request: GuestRequest): void {
  useNotificationStore.getState().addToast(guestRequestMessage(request), {
    key: guestRequestToastKey(request.id),
    // A guest is waiting: the toast stays until someone takes the request.
    persistent: true,
    action: {
      label: staffText('taken'),
      run: async () => {
        const result = await useGuestRequestsStore.getState().acknowledge(request.id);
        // A failed acknowledge keeps the toast (which then shows a retry hint) so the
        // tap does not look like it worked; the badge stays too.
        if (result !== 'failed') {
          useNotificationStore.getState().removeToastsByKey(guestRequestToastKey(request.id));
        }
        return result;
      },
    },
  });
}

/** Chime + toast for a single newly seen request (a WS push arrives one at a time). */
export function announceGuestRequest(request: GuestRequest): void {
  playChime();
  addGuestRequestToast(request);
}

/** Called for a WS "acknowledged" push and after a local acknowledge. */
export function retractGuestRequest(id: string, taken?: GuestRequest): void {
  useGuestRequestsStore.getState().receiveAcknowledged(id, taken);
  useNotificationStore.getState().removeToastsByKey(guestRequestToastKey(id));
}
