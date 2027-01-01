import { create } from 'zustand';
import type { AxiosError } from 'axios';
import {
  BoardItem,
  BoardOrder,
  BoardResponse,
  BumpResponse,
  BumpTarget,
  ItemStatus,
} from '@/types/kds';
import { boardApi } from '@/api/endpoints';
import { logger } from '@/utils/logger';
import { useAuthStore } from '@/stores/authStore';
import { isGatewayLock, isHardLock, licenceLockOf, type LicenceLock } from '@/utils/licenceLock';
import { boardCacheKey, loadBoardCache, saveBoardCache } from '@/utils/boardCache';
import { clearBoardCaches, onBoardCachesCleared } from '@/utils/clearBoardCaches';

interface KDSState {
  /** ID trenutne kuhinjske stanice. */
  stationId: string | null;
  stationName: string | null;
  stationCode: string | null;
  /** ID lokacije kojoj stanica pripada (potreban za pozive API-ja). */
  locationId: string | null;
  /** Aktivne narudžbe na board-u. */
  orders: BoardOrder[];
  /** A stale board can still list an order whose write was definitively refused. */
  unavailableOrderIds: ReadonlySet<string>;
  /** Board je "uživo" (poslednji sync uspio, WS ili polling — za UI indikator). */
  isConnected: boolean;
  /**
   * Stvarni WebSocket transport status (odvojeno od `isConnected`, koji
   * pokriva i poll-fallback uspeh). Koristi ga useBoardSync da odluči
   * kad ubrzati polling (WS pao) i kad ponovo poslati board:subscribe
   * (WS se upravo (re)povezao).
   */
  wsConnected: boolean;
  /** The live socket is the gateway's own (/ws/kds-local): the cloud is out of reach (T-044). */
  wsLocal: boolean;
  /** Kada je board posljednji put sinkroniziran. */
  lastUpdatedAt: number | null;
  /** ID-jevi stavki koje su trenutno u bump-u (onemogući dvostruki tap). */
  bumpingIds: string[];
  /** Bump u letu: ciljni status + zadnji status koji je server javio (za rollback). */
  pendingBumps: Record<string, { to: BumpTarget; from: ItemStatus }>;
  /**
   * Bump koji je gateway primio u lokalni red (202): oblak ga još nema, pa stariji snimak table ne
   * sme da vrati stavku nazad. Drži se dok tabla ne pokaže isti ili dalji status bez `pendingSync`,
   * dok tabla ne javi `syncFailed`, dok stavka ne nestane iz `items` i `readyItems`, do uspešnog
   * recall-a ili najviše QUEUED_BUMP_HOLD_MS.
   */
  queuedBumps: Record<string, { to: BumpTarget; at: number }>;
  /** Prekid komunikacije → prikaži u UI. */
  error: string | null;
  /**
   * Licencni lock: iz 402 (LicenceGuard) ili iz /licence/status. Skida ga samo status VALID/GRACE
   * (ili pad sesije): pod pravim istekom čitanje i bump i dalje prolaze, pa uspeh nije dokaz obnove.
   */
  licenceLocked: LicenceLock | null;
  /**
   * Lock je došao od site gateway-a (423): to je njegova presuda (npr. sumnja na vraćen sat), pa ga
   * oblačni /licence/status ne skida. Skida ga čitanje koje gateway opet služi (useBoardSync, Expo).
   */
  licenceLockFromGateway: boolean;
  /** Broj montiranih useBoardSync-ova: bez njih niko ne skida gateway lock, pa se 423 tada upisuje kao oblačni. */
  stationMounts: number;
  addStationMount: (delta: 1 | -1) => void;
  /** Raste kad 402 ili uspeh pod lockom traži da useLicenceStatus odmah ponovo pročita status. */
  licenceRecheckSeq: number;
  /** Raste sa svakim 402 lock-om: status pročitan pre njega je zastareo i ne sme da ga skine. */
  licenceLockSeq: number;
  /** Zadnje čitanje je pravi neuspeh (ne 402): vraća čip i alarm i pod licencnim lockom. */
  readFailed: boolean;
  /** Board na ekranu je sačuvani snimak (vreme snimka), ne živo stanje. */
  cachedAt: number | null;
  /** Odakle je tabla na ekranu: 'local' = lokalna kopija gateway-a (oblak nedostupan), ne živo stanje. */
  boardSource: 'cloud' | 'local';
  /** Kada je gateway poslednji put dobio ovu tablu od oblaka (ISO); null = nikad ili nepoznato. */
  boardLastSyncedAt: string | null;
  /** Gateway kaže da lokalna kopija još nije popunjena; odsutno = false. */
  mirrorEmpty: boolean;
  /** Triggers one immediate board read when a write's result is unknown or an order is unavailable. */
  boardRefreshSeq: number;
  /** When a bump went unanswered, for the short uncertainty notice. */
  bumpOutcomeUnknownAt: number | null;
  /** Kada je recall odbijen jer traži vezu (409 KDS_RECALL_NEEDS_CLOUD): za kratku napomenu, null = nema je. */
  recallNeedsCloudAt: number | null;
  /** Short notice for a refused action, a closed order, or an unanswered recall. */
  recallFailedNotice: { text: string; at: number } | null;

  setStation: (station: {
    id: string;
    locationId: string;
    name?: string | null;
    code?: string | null;
  }) => void;
  clearStation: () => void;
  setConnected: (connected: boolean) => void;
  setWsConnected: (connected: boolean, local?: boolean) => void;
  setError: (error: string | null) => void;
  setLicenceLocked: (lock: LicenceLock | null, fromGateway?: boolean) => void;
  /** 402 od LicenceGuard-a (ili 423 gateway-a): postavi lock i zatraži ponovno čitanje statusa. */
  lockLicence: (lock: LicenceLock, fromGateway?: boolean) => void;
  /** The gateway served again: its own lock (only) goes, to the lock it reports if any. */
  liftGatewayLock: (lock?: LicenceLock | null) => void;
  /** Uspešan rad dok je lock aktivan: zatraži ponovno čitanje statusa (možda je obnovljena). */
  recheckLicenceIfLocked: () => void;
  setReadFailed: (failed: boolean) => void;
  /** Prazan board, živo čitanje odbijeno: prikaži poslednji sačuvani snimak ako ga ima. */
  restoreCachedBoard: () => void;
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

/** Sortiraj narudžbe: starije prvo (najduže čekanje), urgent prvi. */
function sortOrders(orders: BoardOrder[]): BoardOrder[] {
  return [...orders].sort((a, b) => {
    const aUrgent = a.type === 'urgent' ? 0 : 1;
    const bUrgent = b.type === 'urgent' ? 0 : 1;
    if (aUrgent !== bUrgent) return aUrgent - bUrgent;
    return (a.elapsedSeconds ?? 0) - (b.elapsedSeconds ?? 0);
  });
}

/** How long a bump queued on the gateway overrides an older board (design 5: at most 10 min). */
export const QUEUED_BUMP_HOLD_MS = 10 * 60_000;

const STATUS_RANK: Record<ItemStatus, number> = { sent: 0, preparing: 1, ready: 2 };

/** An item the cloud cancelled that the gateway holds on the board (#442): shown, never live work. */
export function isHeldItem(item: BoardItem): boolean {
  return item.offBoard === true || item.status === 'cancelled';
}

/**
 * The gateway added this order only to host items the cloud cancelled (#442): its status and age
 * are the last known ones, not live work. An empty order is not one of these.
 */
export function hostsOnlyHeldItems(order: BoardOrder): boolean {
  return (
    order.items.length > 0 && order.items.every(isHeldItem) && (order.readyItems ?? []).length === 0
  );
}

/** The gateway holds this item for one reason only: the cloud cancelled it, so a bump is refused. */
function itemCancelled(err: unknown): boolean {
  const res = (err as { response?: { status?: unknown; data?: { code?: unknown } } } | null)
    ?.response;
  return res?.status === 409 && res.data?.code === 'KDS_ITEM_CANCELLED';
}

/** The status a gateway `noop` reports, if it is one the board can show. */
function noopStatus(status: unknown): BumpTarget | null {
  return status === 'preparing' || status === 'ready' ? status : null;
}

/**
 * The lock as state. A blocked licence (suspended/revoked/cancelled) or none at all (never licensed,
 * cancelled subscription) may not read at all (owner's decision): the board leaves the screen and
 * every saved copy is dropped, so a restart brings nothing back. lastUpdatedAt goes too, or the
 * board after a lift would count as all-new and beep.
 */
function lockState(lock: LicenceLock | null, fromGateway = false): Partial<KDSState> {
  const licenceLockFromGateway = lock !== null && fromGateway;
  if (!isHardLock(lock)) return { licenceLocked: lock, licenceLockFromGateway };
  // Also drops the gateway's queue (onBoardCachesCleared below): after a lift it would lay old
  // statuses over the new board.
  clearBoardCaches();
  return {
    licenceLocked: lock,
    licenceLockFromGateway,
    orders: [],
    cachedAt: null,
    lastUpdatedAt: null,
  };
}

/** How long the "result unknown" notice stays. */
export const BUMP_UNKNOWN_NOTICE_MS = 5_000;

/** A gateway timeout or a lost browser response can happen after the server committed the write. */
function actionResultUnknown(err: unknown): boolean {
  const failure = err as AxiosError | null | undefined;
  if (failure?.response) return failure.response.status === 504;
  return (
    !!failure?.request ||
    failure?.code === 'ERR_NETWORK' ||
    failure?.code === 'ECONNABORTED' ||
    failure?.code === 'ETIMEDOUT'
  );
}

function unavailableOrderReason(err: unknown): 'zatvorena' | 'otkazana' | null {
  const res = (err as AxiosError<{ code?: string; message?: unknown }> | null)?.response;
  if (res?.status !== 400 && res?.status !== 409) return null;
  if (res.data?.code === 'KDS_ORDER_CLOSED') return 'zatvorena';
  if (res.data?.code === 'KDS_ORDER_CANCELLED') return 'otkazana';
  // The cloud's current bump and recall errors carry the order status only in this message.
  const message = res.data?.message;
  if (typeof message !== 'string') return null;
  const status =
    /^Narudžba je (closed|voided|cancelled) - nije moguće (?:bump|recall)-ovati stavke$/.exec(
      message
    )?.[1];
  return status ? (status === 'closed' ? 'zatvorena' : 'otkazana') : null;
}

function dismissUnavailableOrder(
  s: KDSState,
  order: BoardOrder,
  reason: 'zatvorena' | 'otkazana',
  cacheKey: string | null
) {
  const keepOrder = (o: BoardOrder) => o.orderId !== order.orderId;
  const cached = loadBoardCache<BoardResponse>(cacheKey);
  if (cached && Array.isArray(cached.data.orders)) {
    // A refused write removes the ticket even if the next read fails. Keep the snapshot's age.
    saveBoardCache(
      cacheKey,
      { ...cached.data, orders: cached.data.orders.filter(keepOrder) },
      cached.savedAt
    );
  }
  return {
    unavailableOrderIds: new Set([...s.unavailableOrderIds, order.orderId]),
    orders: s.orders.filter(keepOrder),
    boardRefreshSeq: s.boardRefreshSeq + 1,
    bumpOutcomeUnknownAt: null,
    recallNeedsCloudAt: null,
    recallFailedNotice: { text: `Narudžba #${order.orderNumber} je ${reason}.`, at: Date.now() },
  };
}

/** How long the "recall waits for the link" notice stays (409 KDS_RECALL_NEEDS_CLOUD). */
export const RECALL_NOTICE_MS = 5_000;
export const RECALL_NEEDS_CLOUD_MESSAGE = 'Vraćanje stavke radi kad se veza vrati.';

export const RECALL_UNKNOWN_MESSAGE =
  'Ishod vraćanja stavke nije poznat. Proverite stanje na tabli.';
export const RECALL_FAILED_MESSAGE = 'Vraćanje stavke nije uspelo.';
export const BUMP_FAILED_MESSAGE = 'Promena stanja stavke nije uspela. Pokušajte ponovo.';
/** 409 KDS_RECALL_NOT_APPLICABLE: the cloud refused or never received this item's finish. */
export const RECALL_NOT_APPLICABLE_MESSAGE = 'Stavka nije potvrđena u oblaku.';

function recallNotApplicable(err: unknown): boolean {
  const res = (err as { response?: { status?: unknown; data?: { code?: unknown } } } | null)
    ?.response;
  return res?.status === 409 && res.data?.code === 'KDS_RECALL_NOT_APPLICABLE';
}

/** The gateway never undoes a ready item itself: offline, or with a bump not yet delivered, it refuses. */
function recallNeedsCloud(err: unknown): boolean {
  const res = (err as { response?: { status?: unknown; data?: { code?: unknown } } } | null)
    ?.response;
  return res?.status === 409 && res.data?.code === 'KDS_RECALL_NEEDS_CLOUD';
}

function finishBump(s: KDSState, itemId: string) {
  const pendingBumps = { ...s.pendingBumps };
  delete pendingBumps[itemId];
  return { bumpingIds: s.bumpingIds.filter((id) => id !== itemId), pendingBumps };
}

function lastKnownOrders(s: KDSState, orderId: string, itemId: string) {
  const pending = s.pendingBumps[itemId];
  if (!pending) return s.orders;
  return s.orders.map((o) =>
    o.orderId === orderId
      ? {
          ...o,
          items: o.items.map((i) =>
            i.id === itemId && !isHeldItem(i) ? { ...i, status: pending.from } : i
          ),
        }
      : o
  );
}

function withoutQueuedBump(s: KDSState, itemId: string) {
  const queuedBumps = { ...s.queuedBumps };
  delete queuedBumps[itemId];
  return queuedBumps;
}

export const useKDSStore = create<KDSState>()((set, get) => ({
  stationId: null,
  stationName: null,
  stationCode: null,
  locationId: null,
  orders: [],
  unavailableOrderIds: new Set(),
  isConnected: false,
  wsConnected: false,
  wsLocal: false,
  lastUpdatedAt: null,
  bumpingIds: [],
  pendingBumps: {},
  queuedBumps: {},
  error: null,
  licenceLocked: null,
  licenceLockFromGateway: false,
  stationMounts: 0,
  addStationMount: (delta) => set((s) => ({ stationMounts: Math.max(0, s.stationMounts + delta) })),
  licenceRecheckSeq: 0,
  licenceLockSeq: 0,
  readFailed: false,
  cachedAt: null,
  boardRefreshSeq: 0,
  boardSource: 'cloud',
  boardLastSyncedAt: null,
  mirrorEmpty: false,
  bumpOutcomeUnknownAt: null,
  recallNeedsCloudAt: null,
  recallFailedNotice: null,

  setStation: (station) =>
    set((s) => ({
      // Another station is a first load: without this the old board stayed on screen and the new
      // station's whole board was announced (and beeped) as new orders.
      ...(s.stationId !== station.id ? { orders: [], lastUpdatedAt: null, cachedAt: null } : {}),
      stationId: station.id,
      stationName: station.name ?? null,
      stationCode: station.code ?? null,
      locationId: station.locationId,
      error: null,
      readFailed: false,
    })),

  clearStation: () =>
    set({
      stationId: null,
      stationName: null,
      stationCode: null,
      locationId: null,
      orders: [],
      isConnected: false,
      wsConnected: false,
      wsLocal: false,
      lastUpdatedAt: null,
      bumpingIds: [],
      pendingBumps: {},
      queuedBumps: {},
      cachedAt: null,
      readFailed: false,
    }),

  setConnected: (connected) => set({ isConnected: connected }),

  setWsConnected: (connected, local = false) =>
    set({ wsConnected: connected, wsLocal: connected && local }),

  setError: (error) => set({ error }),

  setLicenceLocked: (lock, fromGateway) => set(lockState(lock, fromGateway)),

  lockLicence: (lock, fromGateway) =>
    set((s) => ({
      // A refusal never softens a hard lock: the gateway's generic 423 says "expired" for a
      // cancelled licence too. Only the status read (setLicenceLocked) may soften or lift it.
      ...(isHardLock(s.licenceLocked) && !isHardLock(lock) ? {} : lockState(lock, fromGateway)),
      licenceRecheckSeq: s.licenceRecheckSeq + 1,
      licenceLockSeq: s.licenceLockSeq + 1,
    })),

  liftGatewayLock: (lock = null) => {
    if (get().licenceLockFromGateway) set(lockState(lock, true));
  },

  recheckLicenceIfLocked: () => {
    if (get().licenceLocked) set((s) => ({ licenceRecheckSeq: s.licenceRecheckSeq + 1 }));
  },

  setReadFailed: (failed) => set({ readFailed: failed }),

  restoreCachedBoard: () => {
    const s = get();
    // A hard lock shows no board, a saved one included.
    if (isHardLock(s.licenceLocked)) return;
    const cached = loadBoardCache<BoardResponse>(boardCacheKey(s.locationId, s.stationId));
    if (!cached || !Array.isArray(cached.data.orders)) return;
    set({
      orders: sortOrders(cached.data.orders.filter((o) => !s.unavailableOrderIds.has(o.orderId))),
      cachedAt: cached.savedAt,
      stationName: cached.data.station?.name ?? s.stationName,
    });
  },

  setBoard: (board) => {
    const prev = get();
    // Hard lock: a board the cloud (or the WS) still sends is neither shown nor saved. The read that
    // carried it asks for a status re-read; once that lifts the lock the next poll shows it.
    if (isHardLock(prev.licenceLocked)) return;
    // A snapshot older than an unconfirmed bump must not undo the cook's tap: keep the optimistic
    // status, but remember what the server said so a failed bump rolls back to that, not to a
    // status captured before the snapshot.
    const pendingBumps = { ...prev.pendingBumps };
    // A bump the gateway queued holds the same way until the board catches up. It goes first, so
    // a later failed bump rolls back to the queued status, never below what the gateway accepted.
    const now = Date.now();
    const boardOrders = board.orders.filter((o) => !prev.unavailableOrderIds.has(o.orderId));
    const boardItems = boardOrders.flatMap((o) => [...o.items, ...(o.readyItems ?? [])]);
    const queuedBumps = Object.fromEntries(
      Object.entries(prev.queuedBumps).filter(
        ([id, q]) => boardItems.some((i) => i.id === id) && now - q.at < QUEUED_BUMP_HOLD_MS
      )
    );
    // Released when the cloud refused it (the board's status and mark win), or when the board shows
    // the target or further as confirmed. A status the gateway itself still marks pendingSync is
    // not the cloud's: the cloud's next older snapshot would make the item jump back.
    for (const i of boardItems) {
      const queued = queuedBumps[i.id];
      if (
        queued &&
        (i.status === 'cancelled' ||
          i.syncFailed ||
          (!i.pendingSync && STATUS_RANK[i.status] >= STATUS_RANK[queued.to]))
      )
        delete queuedBumps[i.id];
    }
    const orders = boardOrders.map((o) => ({
      ...o,
      items: o.items.map((i) => {
        // A held item is never shown with a live status, whatever tap is still in flight.
        if (i.offBoard || i.status === 'cancelled') return i;
        // The guard above leaves a live status; TS narrows i.status but not i itself.
        let item = i as BoardItem & { status: ItemStatus };
        const queued = queuedBumps[i.id];
        // Held over an older status: say it still waits for the cloud, never show it as confirmed.
        if (queued && STATUS_RANK[i.status] < STATUS_RANK[queued.to])
          item = { ...i, status: queued.to, pendingSync: true };
        const pending = pendingBumps[i.id];
        if (pending) {
          pendingBumps[i.id] = { ...pending, from: item.status };
          item = { ...item, status: pending.to };
        }
        return item;
      }),
    }));
    const sorted = sortOrders(orders);

    // A host order of cancelled items is no new work: no sound, no "Nova porudžbina".
    const live = (list: BoardOrder[]) => list.filter((o) => !hostsOnlyHeldItems(o));
    const prevOrderIds = new Set(live(prev.orders).map((o) => o.orderId));
    const newOrderIds = new Set(live(sorted).map((o) => o.orderId));

    // Novi (pridošli) order → signal za zvuk (radi u UI sloju).
    // After a link outage the cloud gives an order shown as "L-3" its own id and number. Its items
    // keep their ids, so an order whose item the screen already showed is not new work.
    const prevItemIds = new Set(
      live(prev.orders).flatMap((o) => [...o.items, ...(o.readyItems ?? [])].map((i) => i.id))
    );
    const incoming: BoardOrder[] = [];
    for (const order of live(sorted)) {
      const alreadyShown = [...order.items, ...(order.readyItems ?? [])].some((i) =>
        prevItemIds.has(i.id)
      );
      if (!prevOrderIds.has(order.orderId) && !alreadyShown) incoming.push(order);
    }
    const removedCount = [...prevOrderIds].filter((id) => !newOrderIds.has(id)).length;

    set({
      orders: sorted,
      pendingBumps,
      queuedBumps,
      lastUpdatedAt: Date.now(),
      stationName: board.station?.name ?? prev.stationName,
      stationCode: board.station?.code ?? prev.stationCode,
      error: null,
      cachedAt: null,
      isConnected: true,
      boardSource: board.source === 'local' ? 'local' : 'cloud',
      boardLastSyncedAt: board.lastSyncedAt ?? null,
      mirrorEmpty: board.mirrorEmpty === true,
    });
    saveBoardCache(boardCacheKey(prev.locationId, prev.stationId), {
      ...board,
      orders: boardOrders,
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
    if (state.bumpingIds.includes(itemId)) return;

    // Pronađi stavku i njen trenutni status.
    const order = state.orders.find((o) => o.orderId === orderId);
    const item = order?.items.find((i) => i.id === itemId);
    // A held item has no bump: the gateway answers 409 KDS_ITEM_CANCELLED anyway.
    if (!order || !item || item.offBoard || item.status === 'cancelled') return;
    if (item.status === toStatus) return;

    const fromStatus = item.status;
    const cacheKey = boardCacheKey(state.locationId, state.stationId);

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

    let res: BumpResponse | undefined;
    try {
      res = await boardApi.bump(itemId, { orderId, toStatus });
    } catch (err) {
      if (actionResultUnknown(err)) {
        // Drop the optimistic display and keep the last board state until the reread answers.
        logger.warn('Ishod bump-a nije poznat, osvežavamo tablu', { itemId, toStatus });
        set((s) => ({
          ...finishBump(s, itemId),
          orders: lastKnownOrders(s, orderId, itemId),
          boardRefreshSeq: s.boardRefreshSeq + 1,
          bumpOutcomeUnknownAt: Date.now(),
          recallFailedNotice: null,
        }));
        return;
      }
      const unavailableReason = unavailableOrderReason(err);
      if (unavailableReason) {
        set((s) => ({
          ...finishBump(s, itemId),
          ...dismissUnavailableOrder(s, order, unavailableReason, cacheKey),
        }));
        return;
      }
      if (itemCancelled(err)) {
        // Not an outage: the cloud cancelled the item. Show it the way the next board will (#442).
        logger.warn('Stavka je otkazana u oblaku', { itemId, toStatus });
        set((s) => ({
          ...finishBump(s, itemId),
          orders: s.orders.map((o) =>
            o.orderId === orderId
              ? {
                  ...o,
                  items: o.items.map((i) =>
                    i.id === itemId
                      ? {
                          ...i,
                          status: 'cancelled' as const,
                          offBoard: true,
                          syncFailed: true,
                          syncFailedReason: 'item_cancelled',
                          pendingSync: false,
                        }
                      : i
                  ),
                }
              : o
          ),
        }));
        return;
      }
      logger.error('Bump stavke nije uspio', { itemId, toStatus, err });
      const lock = licenceLockOf(err);
      if (lock) get().lockLicence(lock, isGatewayLock(err) && get().stationMounts > 0);
      // A lock has its own screen; any other failure used to flip the button back in silence.
      else set({ recallFailedNotice: { text: BUMP_FAILED_MESSAGE, at: Date.now() } });
      set((s) => ({ ...finishBump(s, itemId), orders: lastKnownOrders(s, orderId, itemId) }));
      return;
    }

    // Site gateway answers. Neither proves the cloud accepted a write, so the licence lock stays.
    if (res?.noop) {
      // Already at the target or further (another screen): show what the gateway has.
      const current = noopStatus(res.status);
      set((s) => ({
        ...finishBump(s, itemId),
        orders: current
          ? s.orders.map((o) =>
              o.orderId === orderId
                ? {
                    ...o,
                    items: o.items.map((i) => (i.id === itemId ? { ...i, status: current } : i)),
                  }
                : o
            )
          : s.orders,
      }));
      return;
    }
    if (res?.pendingSync) {
      // 202: committed to the gateway's queue. No rollback from here on. A hard lock that landed
      // while it was in flight has emptied the queue; this answer must not refill it.
      set((s) => ({
        ...finishBump(s, itemId),
        queuedBumps: isHardLock(s.licenceLocked)
          ? s.queuedBumps
          : { ...s.queuedBumps, [itemId]: { to: toStatus, at: Date.now() } },
      }));
      return;
    }

    // An accepted bump does not lift the lock: an expired licence still lets finishing work through.
    // It only asks for an early status re-read, which lifts the lock if the licence was renewed.
    set((s) => finishBump(s, itemId));
    get().recheckLicenceIfLocked();
  },

  recallItem: async (orderId, itemId, reason) => {
    const state = get();
    if (state.bumpingIds.includes(itemId) || state.unavailableOrderIds.has(orderId)) return;
    const order = state.orders.find((o) => o.orderId === orderId);
    const cacheKey = boardCacheKey(state.locationId, state.stationId);

    set((s) => ({ bumpingIds: [...s.bumpingIds, itemId] }));
    try {
      await boardApi.recall(itemId, { orderId, reason });
      // No optimistic local mutation — the item lives in `readyItems`, and
      // the next board:sync/poll (triggered server-side by the recall's own
      // board-changed event) will move it back into `items`. Trying to
      // hand-roll that move here would duplicate getBoard's derivation logic
      // on the client for a case (recall) that isn't on the hot path.
      // The recall replaces a queued bump of this item: its hold must not lay 'ready' back over it.
      set((s) => ({ queuedBumps: withoutQueuedBump(s, itemId) }));
      set({ recallNeedsCloudAt: null, recallFailedNotice: null });
      get().recheckLicenceIfLocked();
    } catch (err) {
      if (actionResultUnknown(err)) {
        // Not a refusal: the cloud may have undone it. No retry from here; one board read decides.
        logger.warn('Ishod recall-a nije poznat, osvežavamo tablu', { itemId, orderId });
        set((s) => ({
          queuedBumps: withoutQueuedBump(s, itemId),
          boardRefreshSeq: s.boardRefreshSeq + 1,
          recallNeedsCloudAt: null,
          recallFailedNotice: { text: RECALL_UNKNOWN_MESSAGE, at: Date.now() },
        }));
        return;
      }
      const unavailableReason = unavailableOrderReason(err);
      if (order && unavailableReason) {
        set((s) => dismissUnavailableOrder(s, order, unavailableReason, cacheKey));
        return;
      }
      if (recallNeedsCloud(err)) {
        // Not an error and not a lock: the item stays as it is; a short notice says why.
        logger.warn('Recall čeka vezu sa oblakom', { itemId, orderId });
        set({ recallNeedsCloudAt: Date.now() });
        return;
      }
      logger.error('Recall stavke nije uspio', { itemId, orderId, err });
      const lock = licenceLockOf(err);
      if (lock) get().lockLicence(lock, isGatewayLock(err) && get().stationMounts > 0);
      // A lock has its own screen; every other failure used to end in silence.
      else {
        const text = recallNotApplicable(err)
          ? RECALL_NOT_APPLICABLE_MESSAGE
          : RECALL_FAILED_MESSAGE;
        set({ recallFailedNotice: { text, at: Date.now() } });
      }
    } finally {
      set((s) => ({ bumpingIds: s.bumpingIds.filter((id) => id !== itemId) }));
    }
  },
}));

// A lock belongs to the restaurant whose session saw it: a sign-out, a dropped session or another
// tenant must not inherit it. Subscribed from here because authStore must not import this store
// (boardCache -> authStore would close a cycle). Unpair is a full page load, which clears memory.
useAuthStore.subscribe((s, prev) => {
  const sessionEnded = prev.isAuthenticated && !s.isAuthenticated;
  const tenantChanged = (s.user?.tenantId ?? null) !== (prev.user?.tenantId ?? null);
  if (sessionEnded || tenantChanged) useKDSStore.getState().setLicenceLocked(null);
});

// Every path that drops the saved boards (sign-out, unpair, rejection, a hard lock) drops the
// gateway's queued statuses with them.
onBoardCachesCleared(() =>
  useKDSStore.setState({ queuedBumps: {}, unavailableOrderIds: new Set() })
);
