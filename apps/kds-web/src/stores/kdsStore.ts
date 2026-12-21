import { create } from 'zustand';
import { BoardOrder, BoardResponse, BumpTarget, ItemStatus } from '@/types/kds';
import { boardApi } from '@/api/endpoints';
import { logger } from '@/utils/logger';
import { isLicenceLockedError } from '@/utils/licenceLock';

interface KDSState {
  /** ID trenutne kuhinjske stanice. */
  stationId: string | null;
  stationName: string | null;
  stationCode: string | null;
  /** ID lokacije kojoj stanica pripada (potreban za pozive API-ja). */
  locationId: string | null;
  /** Aktivne narudžbe na board-u. */
  orders: BoardOrder[];
  /** Board je "uživo" (poslednji sync uspio, WS ili polling — za UI indikator). */
  isConnected: boolean;
  /**
   * Stvarni WebSocket transport status (odvojeno od `isConnected`, koji
   * pokriva i poll-fallback uspeh). Koristi ga useBoardSync da odluči
   * kad ubrzati polling (WS pao) i kad ponovo poslati board:subscribe
   * (WS se upravo (re)povezao).
   */
  wsConnected: boolean;
  /** Kada je board posljednji put sinkroniziran. */
  lastUpdatedAt: number | null;
  /** ID-jevi stavki koje su trenutno u bump-u (onemogući dvostruki tap). */
  bumpingIds: string[];
  /** Bump u letu: ciljni status + zadnji status koji je server javio (za rollback). */
  pendingBumps: Record<string, { to: BumpTarget; from: ItemStatus }>;
  /** Prekid komunikacije → prikaži u UI. */
  error: string | null;
  /** Cloud je odgovorio 402 (licenca istekla): primljene narudžbe ostaju, nove akcije stoje. */
  licenceLocked: boolean;
  /** /licence/status kaže expired/none: samo obavijest, čitanje i bump rade dok server ne odbije. */
  licenceExpired: boolean;

  setStation: (station: {
    id: string;
    locationId: string;
    name?: string | null;
    code?: string | null;
  }) => void;
  clearStation: () => void;
  setConnected: (connected: boolean) => void;
  setWsConnected: (connected: boolean) => void;
  setError: (error: string | null) => void;
  setLicenceLocked: (locked: boolean) => void;
  setLicenceExpired: (expired: boolean) => void;
  /** Zamijeni cijeli board (poll / ws board:sync). */
  setBoard: (board: BoardResponse) => void;
  /** Optimistički bump stavke; pri grešci vraća prethodni status. */
  bumpItem: (orderId: string, itemId: string, toStatus: BumpTarget) => Promise<void>;
  /**
   * Recall stavke (ready → preparing, FAZA 3 §27). Ne radi optimistički kao
   * `bumpItem` — stavka trenutno živi u `readyItems`, ne u `items`, pa je
   * jednostavnije i sigurnije sačekati server-potvrdu pa osloniti se na
   * sledeći `board:sync`/poll da premesti stavku, nego ručno duplirati
   * getBoard-ovu items/readyItems podelu na klijentu.
   */
  recallItem: (orderId: string, itemId: string, reason?: string) => Promise<void>;
}

function finishBump(s: KDSState, itemId: string) {
  const pendingBumps = { ...s.pendingBumps };
  delete pendingBumps[itemId];
  return { bumpingIds: s.bumpingIds.filter((id) => id !== itemId), pendingBumps };
}

export const useKDSStore = create<KDSState>()((set, get) => ({
  stationId: null,
  stationName: null,
  stationCode: null,
  locationId: null,
  orders: [],
  isConnected: false,
  wsConnected: false,
  lastUpdatedAt: null,
  bumpingIds: [],
  pendingBumps: {},
  error: null,
  licenceLocked: false,
  licenceExpired: false,

  setStation: (station) =>
    set({
      stationId: station.id,
      stationName: station.name ?? null,
      stationCode: station.code ?? null,
      locationId: station.locationId,
      error: null,
    }),

  clearStation: () =>
    set({
      stationId: null,
      stationName: null,
      stationCode: null,
      locationId: null,
      orders: [],
      isConnected: false,
      wsConnected: false,
      lastUpdatedAt: null,
      bumpingIds: [],
      pendingBumps: {},
    }),

  setConnected: (connected) => set({ isConnected: connected }),

  setWsConnected: (connected) => set({ wsConnected: connected }),

  setError: (error) => set({ error }),

  setLicenceLocked: (locked) => set({ licenceLocked: locked }),

  setLicenceExpired: (expired) => set({ licenceExpired: expired }),

  setBoard: (board) => {
    const prev = get();
    // A snapshot older than an unconfirmed bump must not undo the cook's tap: keep the optimistic
    // status, but remember what the server said so a failed bump rolls back to that, not to a
    // status captured before the snapshot.
    const pendingBumps = { ...prev.pendingBumps };
    const orders = board.orders.map((o) => ({
      ...o,
      items: o.items.map((i) => {
        const pending = pendingBumps[i.id];
        if (!pending) return i;
        pendingBumps[i.id] = { ...pending, from: i.status };
        return { ...i, status: pending.to };
      }),
    }));
    // Sortiraj narudžbe: starije prvo (najduže čekanje), urgent prvi.
    const sorted = [...orders].sort((a, b) => {
      const aUrgent = a.type === 'urgent' ? 0 : 1;
      const bUrgent = b.type === 'urgent' ? 0 : 1;
      if (aUrgent !== bUrgent) return aUrgent - bUrgent;
      return (a.elapsedSeconds ?? 0) - (b.elapsedSeconds ?? 0);
    });

    const prevOrderIds = new Set(prev.orders.map((o) => o.orderId));
    const newOrderIds = new Set(sorted.map((o) => o.orderId));

    // Novi (pridošli) order → signal za zvuk (radi u UI sloju).
    const incoming: BoardOrder[] = [];
    for (const order of sorted) {
      if (!prevOrderIds.has(order.orderId)) incoming.push(order);
    }
    const removedCount = [...prevOrderIds].filter((id) => !newOrderIds.has(id)).length;

    set({
      orders: sorted,
      pendingBumps,
      lastUpdatedAt: Date.now(),
      stationName: board.station?.name ?? prev.stationName,
      stationCode: board.station?.code ?? prev.stationCode,
      error: null,
      licenceLocked: false,
      isConnected: true,
    });

    // Zvuk/alarm samo za stvarne promjene nakon inicijalnog učitavanja.
    if ((incoming.length > 0 || removedCount > 0) && prev.lastUpdatedAt !== null) {
      window.dispatchEvent(
        new CustomEvent('kds:board-changed', {
          detail: { incoming, removedCount },
        })
      );
    }
  },

  bumpItem: async (orderId, itemId, toStatus) => {
    const state = get();

    // Pronađi stavku i njen trenutni status.
    const order = state.orders.find((o) => o.orderId === orderId);
    const item = order?.items.find((i) => i.id === itemId);
    if (!order || !item) return;
    if (item.status === toStatus) return;
    if (state.bumpingIds.includes(itemId)) return;

    const fromStatus = item.status;

    // Optimistička promjena + označi kao u bump-u.
    set((s) => ({
      bumpingIds: [...s.bumpingIds, itemId],
      pendingBumps: { ...s.pendingBumps, [itemId]: { to: toStatus, from: fromStatus } },
      orders: s.orders.map((o) =>
        o.orderId === orderId
          ? {
              ...o,
              items: o.items.map((i) => (i.id === itemId ? { ...i, status: toStatus } : i)),
            }
          : o
      ),
    }));

    try {
      await boardApi.bump(itemId, { orderId, toStatus });
    } catch (err) {
      logger.error('Bump stavke nije uspio', { itemId, toStatus, err });
      if (isLicenceLockedError(err)) set({ licenceLocked: true });
      // Poništi optimističku promjenu, na zadnji status koji je server javio (snapshot u letu).
      set((s) => {
        const rollbackTo = s.pendingBumps[itemId]?.from ?? fromStatus;
        return {
          orders: s.orders.map((o) =>
            o.orderId === orderId
              ? {
                  ...o,
                  items: o.items.map((i) => (i.id === itemId ? { ...i, status: rollbackTo } : i)),
                }
              : o
          ),
        };
      });
      set((s) => finishBump(s, itemId));
      return;
    }

    set((s) => finishBump(s, itemId));
  },

  recallItem: async (orderId, itemId, reason) => {
    const state = get();
    if (state.bumpingIds.includes(itemId)) return;

    set((s) => ({ bumpingIds: [...s.bumpingIds, itemId] }));
    try {
      await boardApi.recall(itemId, { orderId, reason });
      // No optimistic local mutation — the item lives in `readyItems`, and
      // the next board:sync/poll (triggered server-side by the recall's own
      // board-changed event) will move it back into `items`. Trying to
      // hand-roll that move here would duplicate getBoard's derivation logic
      // on the client for a case (recall) that isn't on the hot path.
    } catch (err) {
      logger.error('Recall stavke nije uspio', { itemId, orderId, err });
    } finally {
      set((s) => ({ bumpingIds: s.bumpingIds.filter((id) => id !== itemId) }));
    }
  },
}));
