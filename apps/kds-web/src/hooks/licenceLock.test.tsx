import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { act, renderHook, waitFor } from '@testing-library/react';
import { useBoardSync, FALLBACK_POLL_INTERVAL_MS } from './useBoardSync';
import { useKDSStore } from '@/stores/kdsStore';
import { useAuthStore } from '@/stores/authStore';
import { boardApi } from '@/api/endpoints';
import {
  isUnexplainedRefusal,
  licenceLockOf,
  LICENCE_LOCK_POLL_INTERVAL_MS,
} from '@/utils/licenceLock';
import { BOARD_CACHE_MAX_AGE_MS, boardCacheKey } from '@/utils/boardCache';
import type { BoardOrder } from '@/types/kds';

vi.mock('@/api/endpoints', () => ({
  boardApi: { get: vi.fn(), bump: vi.fn(), recall: vi.fn() },
}));
vi.mock('@/hooks/useWebSocket', () => ({ useWebSocket: () => ({ send: vi.fn() }) }));
const useIntervalMock = vi.fn();
vi.mock('@/hooks/useInterval', () => ({
  useInterval: (cb: () => void, delay: number | null) => useIntervalMock(cb, delay),
}));

const get = boardApi.get as ReturnType<typeof vi.fn>;
const bump = boardApi.bump as ReturnType<typeof vi.fn>;
const recall = boardApi.recall as ReturnType<typeof vi.fn>;

/** Exactly what apps/cloud-api LicenceGuard throws (licence.guard.ts). */
const expired = (code = 'subscription_expired') => ({
  response: {
    status: 402,
    data: { statusCode: 402, message: 'Licenca je istekla ili suspendovana.', code },
  },
});

const received = {
  orderId: 'o1',
  type: 'normal',
  elapsedSeconds: 0,
  readyItems: [],
  items: [{ id: 'i1', status: 'preparing', elapsedSeconds: 0 }],
} as unknown as BoardOrder;
const board = (orders: BoardOrder[]) => ({ station: { id: 's1', code: 'K', name: 'K' }, orders });
const lastDelay = () => useIntervalMock.mock.calls.at(-1)?.[1];

describe('licence lock contract (cloud-api LicenceGuard)', () => {
  it('maps only the three licence codes to a lock; another 402 (module, limit) is not one', () => {
    expect(licenceLockOf(expired('subscription_expired'))).toBe('expired');
    expect(licenceLockOf(expired('no_entitlement'))).toBe('none');
    expect(licenceLockOf(expired('licence_blocked'))).toBe('blocked');
    expect(licenceLockOf(expired('module_not_enabled'))).toBeNull();
    expect(licenceLockOf(expired('toString'))).toBeNull();
    expect(isUnexplainedRefusal(expired('module_not_enabled'))).toBe(true);
    expect(isUnexplainedRefusal(expired('subscription_expired'))).toBe(false);
    expect(isUnexplainedRefusal(new Error('Network Error'))).toBe(false);
    expect(
      licenceLockOf({ response: { status: 403, data: { code: 'no_entitlement' } } })
    ).toBeNull();
    expect(licenceLockOf({ response: { status: 402, data: {} } })).toBeNull();
    expect(licenceLockOf(new Error('402'))).toBeNull();
  });
});

describe('KDS under an expired licence', () => {
  afterEach(() => localStorage.clear());

  beforeEach(() => {
    vi.clearAllMocks();
    localStorage.clear();
    useAuthStore.setState({ user: null });
    useKDSStore.setState({
      stationId: 's1',
      locationId: 'l1',
      orders: [received],
      lastUpdatedAt: 1,
      isConnected: true,
      wsConnected: false,
      licenceLocked: null,
      readFailed: false,
      cachedAt: null,
      bumpingIds: [],
      pendingBumps: {},
      error: null,
    });
  });

  it('a refused read keeps received orders, shows no retry error and slows polling', async () => {
    get.mockRejectedValue(expired());
    renderHook(() => useBoardSync());
    await waitFor(() => expect(useKDSStore.getState().licenceLocked).toBe('expired'));
    expect(useKDSStore.getState().orders).toEqual([received]);
    expect(useKDSStore.getState().error).toBeNull();
    await waitFor(() => expect(lastDelay()).toBe(LICENCE_LOCK_POLL_INTERVAL_MS));
  });

  it('a refused read drops isConnected when the WS is down, keeps it when the WS delivers', async () => {
    get.mockRejectedValue(expired());
    useKDSStore.setState({ wsConnected: true, isConnected: true });
    const { unmount } = renderHook(() => useBoardSync());
    await waitFor(() => expect(useKDSStore.getState().licenceLocked).toBe('expired'));
    expect(useKDSStore.getState().isConnected).toBe(true);
    unmount();

    useKDSStore.setState({ wsConnected: false, isConnected: true, licenceLocked: null });
    renderHook(() => useBoardSync());
    await waitFor(() => expect(useKDSStore.getState().licenceLocked).toBe('expired'));
    expect(useKDSStore.getState().isConnected).toBe(false);
  });

  it('a real outage after the lock sets the error and returns to the fast poll; a later refusal clears it', async () => {
    get.mockRejectedValue(expired());
    renderHook(() => useBoardSync());
    await waitFor(() => expect(lastDelay()).toBe(LICENCE_LOCK_POLL_INTERVAL_MS));

    get.mockRejectedValue(new Error('Network Error'));
    await act(async () => useIntervalMock.mock.calls.at(-1)![0]());
    await waitFor(() => expect(useKDSStore.getState().error).not.toBeNull());
    expect(useKDSStore.getState().readFailed).toBe(true);
    await waitFor(() => expect(lastDelay()).toBe(FALLBACK_POLL_INTERVAL_MS));

    get.mockRejectedValue(expired());
    await act(async () => useIntervalMock.mock.calls.at(-1)![0]());
    await waitFor(() => expect(useKDSStore.getState().error).toBeNull());
    expect(useKDSStore.getState().readFailed).toBe(false);
  });

  it('no_entitlement locks as "not activated"', async () => {
    get.mockRejectedValue(expired('no_entitlement'));
    renderHook(() => useBoardSync());
    await waitFor(() => expect(useKDSStore.getState().licenceLocked).toBe('none'));
  });

  it('a plain outage is not mistaken for a licence lock', async () => {
    get.mockRejectedValue(new Error('Network Error'));
    renderHook(() => useBoardSync());
    await waitFor(() => expect(useKDSStore.getState().error).not.toBeNull());
    expect(useKDSStore.getState().licenceLocked).toBeNull();
    expect(lastDelay()).toBe(FALLBACK_POLL_INTERVAL_MS);
  });

  it('a refused bump does not throttle a board that still loads', async () => {
    get.mockResolvedValue(board([received]));
    renderHook(() => useBoardSync());
    await waitFor(() => expect(get).toHaveBeenCalled());
    bump.mockRejectedValue(expired());
    await useKDSStore.getState().bumpItem('o1', 'i1', 'ready');
    await waitFor(() => expect(useKDSStore.getState().licenceLocked).toBe('expired'));
    expect(lastDelay()).toBe(FALLBACK_POLL_INTERVAL_MS);
  });

  const itemStatus = () => useKDSStore.getState().orders[0]!.items[0]!.status;

  it.each([
    ['subscription_expired', 'expired'],
    ['module_not_enabled', null],
  ])('a bump refused with 402 %s: optimistic, then rolled back, lock %s', async (code, lock) => {
    let refuse!: (e: unknown) => void;
    bump.mockReturnValue(new Promise((_, reject) => (refuse = reject)));
    expect(itemStatus()).toBe('preparing');
    const seq = useKDSStore.getState().licenceRecheckSeq;

    const pending = useKDSStore.getState().bumpItem('o1', 'i1', 'ready');
    expect(itemStatus()).toBe('ready'); // the cook's tap shows at once
    refuse(expired(code));
    await pending;

    const st = useKDSStore.getState();
    expect(st.orders[0]!.items[0]!.status).toBe('preparing');
    expect(st.bumpingIds).toEqual([]);
    expect(st.licenceLocked).toBe(lock);
    // A licence 402 asks for an early status re-read; another 402 says nothing about the licence.
    expect(st.licenceRecheckSeq).toBe(seq + (lock ? 1 : 0));
  });

  it('a successful read (REST or WS snapshot) does NOT lift the lock: writes may still be refused', () => {
    useKDSStore.setState({ licenceLocked: 'expired' });
    useKDSStore.getState().setBoard(board([]) as never);
    expect(useKDSStore.getState().licenceLocked).toBe('expired');
  });

  it('a successful bump does NOT lift the lock but asks for a status re-read', async () => {
    useKDSStore.setState({ licenceLocked: 'expired', licenceRecheckSeq: 0 });
    bump.mockResolvedValue({});
    await useKDSStore.getState().bumpItem('o1', 'i1', 'ready');
    expect(useKDSStore.getState().licenceLocked).toBe('expired');
    expect(useKDSStore.getState().licenceRecheckSeq).toBe(1);
  });

  it('a successful bump without a lock asks for nothing', async () => {
    useKDSStore.setState({ licenceRecheckSeq: 0 });
    bump.mockResolvedValue({});
    await useKDSStore.getState().bumpItem('o1', 'i1', 'ready');
    expect(useKDSStore.getState().licenceRecheckSeq).toBe(0);
  });

  it('a successful board read under the lock asks for a status re-read', async () => {
    useKDSStore.setState({ licenceLocked: 'expired', licenceRecheckSeq: 0 });
    get.mockResolvedValue(board([received]));
    renderHook(() => useBoardSync());
    await waitFor(() => expect(useKDSStore.getState().licenceRecheckSeq).toBe(1));
    expect(useKDSStore.getState().licenceLocked).toBe('expired');
  });

  it('a successful recall under the lock asks for a status re-read', async () => {
    useKDSStore.setState({ licenceLocked: 'expired', licenceRecheckSeq: 0 });
    recall.mockResolvedValue({});
    await useKDSStore.getState().recallItem('o1', 'i1');
    expect(useKDSStore.getState().licenceLocked).toBe('expired');
    expect(useKDSStore.getState().licenceRecheckSeq).toBe(1);
  });

  it('a refused recall shows the lock instead of failing silently', async () => {
    recall.mockRejectedValue(expired('no_entitlement'));
    await useKDSStore.getState().recallItem('o1', 'i1');
    expect(useKDSStore.getState().licenceLocked).toBe('none');
  });

  it('a sign-out, a dropped session or another tenant clears the lock', () => {
    useAuthStore.setState({ isAuthenticated: true, user: { tenantId: 't1' } as never });
    useKDSStore.setState({ licenceLocked: 'expired' });
    useAuthStore.setState({ isAuthenticated: false, user: null });
    expect(useKDSStore.getState().licenceLocked).toBeNull();

    useAuthStore.setState({ isAuthenticated: true, user: { tenantId: 't1' } as never });
    useKDSStore.setState({ licenceLocked: 'expired' });
    useAuthStore.setState({ user: { tenantId: 't2' } as never });
    expect(useKDSStore.getState().licenceLocked).toBeNull();

    // Behind the gateway there is no user, only a paired session; dropping it (401) clears too.
    useAuthStore.setState({ isAuthenticated: true, user: null });
    useKDSStore.setState({ licenceLocked: 'expired' });
    useAuthStore.getState().clearSession();
    expect(useKDSStore.getState().licenceLocked).toBeNull();

    // An unrelated auth change keeps it.
    useAuthStore.setState({ isAuthenticated: true });
    useKDSStore.setState({ licenceLocked: 'expired' });
    useAuthStore.setState({ error: 'x' });
    expect(useKDSStore.getState().licenceLocked).toBe('expired');
    useAuthStore.setState({ isAuthenticated: false, user: null, error: null });
  });

  it('a recall that fails for another reason is not a lock', async () => {
    recall.mockRejectedValue(new Error('Network Error'));
    await useKDSStore.getState().recallItem('o1', 'i1');
    expect(useKDSStore.getState().licenceLocked).toBeNull();
  });

  it('a successful recall does not lift the lock', async () => {
    useKDSStore.setState({ licenceLocked: 'expired' });
    recall.mockResolvedValue({});
    await useKDSStore.getState().recallItem('o1', 'i1');
    expect(useKDSStore.getState().licenceLocked).toBe('expired');
  });
});

describe('a blocked licence hides the board (owner decision)', () => {
  const cacheKey = () => boardCacheKey('l1', 's1')!;
  const orderIds = () => useKDSStore.getState().orders.map((o) => o.orderId);

  beforeEach(() => {
    vi.clearAllMocks();
    localStorage.clear();
    useAuthStore.setState({ user: { tenantId: 't1' } as never });
    useKDSStore.setState({
      stationId: 's1',
      locationId: 'l1',
      orders: [],
      lastUpdatedAt: null,
      cachedAt: null,
      licenceLocked: null,
      readFailed: false,
      wsConnected: false,
      bumpingIds: [],
      pendingBumps: {},
      error: null,
    });
    // A live board on screen, saved for a restart.
    useKDSStore.getState().setBoard(board([received]) as never);
    // The Expo screen's saved copy goes too.
    localStorage.setItem(boardCacheKey('l1', 'expo')!, JSON.stringify({ savedAt: 1, data: [] }));
  });
  afterEach(() => localStorage.clear());

  it('a board read refused with licence_blocked empties the board and drops every saved copy', async () => {
    expect(localStorage.getItem(cacheKey())).not.toBeNull();
    get.mockRejectedValue(expired('licence_blocked'));
    renderHook(() => useBoardSync());
    await waitFor(() => expect(useKDSStore.getState().licenceLocked).toBe('blocked'));
    expect(orderIds()).toEqual([]);
    expect(useKDSStore.getState().lastUpdatedAt).toBeNull();
    expect(useKDSStore.getState().cachedAt).toBeNull();
    expect(localStorage.length).toBe(0);
  });

  it('a bump refused with licence_blocked empties the board and drops the saved copy', async () => {
    bump.mockRejectedValue(expired('licence_blocked'));
    await useKDSStore.getState().bumpItem('o1', 'i1', 'ready');
    expect(useKDSStore.getState().licenceLocked).toBe('blocked');
    expect(orderIds()).toEqual([]);
    expect(localStorage.length).toBe(0);
  });

  it('after a restart under the block nothing saved comes back', async () => {
    bump.mockRejectedValue(expired('licence_blocked'));
    await useKDSStore.getState().bumpItem('o1', 'i1', 'ready');
    // Restart: memory is gone, including the lock; only localStorage survives.
    useKDSStore.setState({ orders: [], lastUpdatedAt: null, cachedAt: null, licenceLocked: null });
    get.mockRejectedValue(expired('licence_blocked'));
    renderHook(() => useBoardSync());
    await waitFor(() => expect(useKDSStore.getState().licenceLocked).toBe('blocked'));
    expect(orderIds()).toEqual([]);
    expect(useKDSStore.getState().cachedAt).toBeNull();
  });

  it('while blocked a WS snapshot or a served poll neither shows nor saves a board', async () => {
    useKDSStore.getState().lockLicence('blocked');
    useKDSStore.getState().setBoard(board([received]) as never);
    expect(orderIds()).toEqual([]);
    expect(localStorage.length).toBe(0);

    get.mockResolvedValue(board([received]));
    renderHook(() => useBoardSync());
    await waitFor(() => expect(get).toHaveBeenCalled());
    await act(async () => Promise.resolve());
    expect(orderIds()).toEqual([]);
    expect(localStorage.length).toBe(0);
  });

  it('lifting the block reads the board at once, without waiting for the slow lock poll', async () => {
    get.mockRejectedValue(expired('licence_blocked'));
    renderHook(() => useBoardSync());
    await waitFor(() => expect(useKDSStore.getState().licenceLocked).toBe('blocked'));
    const calls = get.mock.calls.length;
    get.mockResolvedValue(board([received]));
    act(() => useKDSStore.getState().setLicenceLocked(null));
    await waitFor(() => expect(orderIds()).toEqual(['o1']));
    expect(get).toHaveBeenCalledTimes(calls + 1);
  });

  it('once the status lifts the lock the next poll brings the board back', () => {
    useKDSStore.getState().lockLicence('blocked');
    useKDSStore.getState().setLicenceLocked(null);
    useKDSStore.getState().setBoard(board([received]) as never);
    expect(orderIds()).toEqual(['o1']);
  });

  it('a new session lifts the block and the board loads again', () => {
    useAuthStore.setState({ isAuthenticated: true, user: { tenantId: 't1' } as never });
    useKDSStore.getState().lockLicence('blocked');
    useAuthStore.setState({ isAuthenticated: false, user: null });
    useKDSStore.getState().setBoard(board([received]) as never);
    expect(orderIds()).toEqual(['o1']);
  });

  it('a real expiry (read or bump refused) keeps the board and its saved copy', async () => {
    bump.mockRejectedValue(expired());
    await useKDSStore.getState().bumpItem('o1', 'i1', 'ready');
    get.mockRejectedValue(expired());
    renderHook(() => useBoardSync());
    await waitFor(() => expect(get).toHaveBeenCalled());
    expect(useKDSStore.getState().licenceLocked).toBe('expired');
    expect(orderIds()).toEqual(['o1']);
    expect(localStorage.getItem(cacheKey())).not.toBeNull();
    // A board the cloud still serves under the expiry is shown.
    useKDSStore.getState().setBoard(board([{ ...received, orderId: 'o2' }]) as never);
    expect(orderIds()).toEqual(['o2']);
  });
});

describe('saved board snapshot (restart while reads are refused)', () => {
  afterEach(() => localStorage.clear());

  const restart = () =>
    useKDSStore.setState({
      orders: [],
      lastUpdatedAt: null,
      cachedAt: null,
      isConnected: false,
      licenceLocked: null,
      error: null,
    });

  beforeEach(() => {
    vi.clearAllMocks();
    localStorage.clear();
    useAuthStore.setState({ user: { tenantId: 't1' } as never });
    useKDSStore.setState({ stationId: 's1', locationId: 'l1', pendingBumps: {}, bumpingIds: [] });
    restart();
  });

  it('a live board is saved and comes back, labelled, after a restart when the read is refused', async () => {
    useKDSStore.getState().setBoard(board([received]) as never);
    const savedAt = JSON.parse(localStorage.getItem(boardCacheKey('l1', 's1')!)!).savedAt;
    restart();

    get.mockRejectedValue(expired());
    renderHook(() => useBoardSync());
    await waitFor(() => expect(useKDSStore.getState().cachedAt).toBe(savedAt));
    expect(useKDSStore.getState().orders.map((o) => o.orderId)).toEqual(['o1']);
    // A snapshot is not a live connection.
    expect(useKDSStore.getState().isConnected).toBe(false);
    expect(useKDSStore.getState().lastUpdatedAt).toBeNull();
  });

  it('brings the station name back with the snapshot', () => {
    useKDSStore.getState().setBoard({
      ...board([received]),
      station: { id: 's1', code: 'R', name: 'Roštilj' },
    } as never);
    restart();
    useKDSStore.setState({ stationName: null });
    useKDSStore.getState().restoreCachedBoard();
    expect(useKDSStore.getState().stationName).toBe('Roštilj');
  });

  it('also comes back when the cloud is unreachable', async () => {
    useKDSStore.getState().setBoard(board([received]) as never);
    restart();
    get.mockRejectedValue(new Error('Network Error'));
    renderHook(() => useBoardSync());
    await waitFor(() => expect(useKDSStore.getState().cachedAt).not.toBeNull());
  });

  it('is not shown when the live read works', async () => {
    useKDSStore.getState().setBoard(board([received]) as never);
    restart();
    get.mockResolvedValue(board([]));
    renderHook(() => useBoardSync());
    await waitFor(() => expect(useKDSStore.getState().lastUpdatedAt).not.toBeNull());
    expect(useKDSStore.getState().orders).toEqual([]);
    expect(useKDSStore.getState().cachedAt).toBeNull();
  });

  it('does not replace orders the screen already has', async () => {
    useKDSStore.getState().setBoard(board([received]) as never);
    const live = { ...received, orderId: 'live' };
    useKDSStore.setState({ orders: [live], lastUpdatedAt: 5 });
    get.mockRejectedValue(expired());
    renderHook(() => useBoardSync());
    await waitFor(() => expect(useKDSStore.getState().licenceLocked).toBe('expired'));
    expect(useKDSStore.getState().orders).toEqual([live]);
    expect(useKDSStore.getState().cachedAt).toBeNull();
  });

  it('is not shown for a blocked licence (a blocked licence does not read)', async () => {
    useKDSStore.getState().setBoard(board([received]) as never);
    restart();
    get.mockRejectedValue(expired('licence_blocked'));
    renderHook(() => useBoardSync());
    await waitFor(() => expect(useKDSStore.getState().licenceLocked).toBe('blocked'));
    expect(useKDSStore.getState().orders).toEqual([]);
    expect(useKDSStore.getState().cachedAt).toBeNull();
  });

  it('is not shown after a 402 that names no licence lock (no board, no promise)', async () => {
    useKDSStore.getState().setBoard(board([received]) as never);
    restart();
    get.mockRejectedValue(expired('module_not_enabled'));
    renderHook(() => useBoardSync());
    await waitFor(() => expect(useKDSStore.getState().readFailed).toBe(true));
    expect(useKDSStore.getState().licenceLocked).toBeNull();
    expect(useKDSStore.getState().orders).toEqual([]);
    expect(useKDSStore.getState().cachedAt).toBeNull();
  });

  it('is ignored once older than 12 hours', async () => {
    localStorage.setItem(
      boardCacheKey('l1', 's1')!,
      JSON.stringify({
        savedAt: Date.now() - BOARD_CACHE_MAX_AGE_MS - 1000,
        data: board([received]),
      })
    );
    get.mockRejectedValue(expired());
    renderHook(() => useBoardSync());
    await waitFor(() => expect(useKDSStore.getState().licenceLocked).toBe('expired'));
    expect(useKDSStore.getState().orders).toEqual([]);
    expect(useKDSStore.getState().cachedAt).toBeNull();
  });

  it('is never another station’s or another restaurant’s board', async () => {
    useKDSStore.getState().setBoard(board([received]) as never);
    restart();
    get.mockRejectedValue(expired());

    useKDSStore.setState({ stationId: 's2' });
    useKDSStore.getState().restoreCachedBoard();
    expect(useKDSStore.getState().orders).toEqual([]);

    useKDSStore.setState({ stationId: 's1' });
    useAuthStore.setState({ user: { tenantId: 't2' } as never });
    useKDSStore.getState().restoreCachedBoard();
    expect(useKDSStore.getState().orders).toEqual([]);
  });

  it('the next live board replaces the snapshot and its label', () => {
    useKDSStore.getState().setBoard(board([received]) as never);
    restart();
    useKDSStore.getState().restoreCachedBoard();
    expect(useKDSStore.getState().cachedAt).not.toBeNull();
    useKDSStore.getState().setBoard(board([]) as never);
    expect(useKDSStore.getState().cachedAt).toBeNull();
    expect(useKDSStore.getState().orders).toEqual([]);
  });

  it('saves nothing when the screen has no restaurant identity', () => {
    useAuthStore.setState({ user: null });
    useKDSStore.getState().setBoard(board([received]) as never);
    expect(localStorage.length).toBe(0);
  });
});
