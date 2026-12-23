import { act, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { boardApi } from '@/api/endpoints';
import { useBoardSync } from '@/hooks/useBoardSync';
import { useKDSStore } from '@/stores/kdsStore';
import { useSettingsStore } from '@/stores/settingsStore';
import type { BoardOrder, BoardResponse } from '@/types/kds';

// State merging after a link drop: store + useBoardSync real, only REST and the socket faked.
// Complements kdsResilience.test.tsx (backoff, banner, offline bump rollback, beeps).
vi.mock('@/hooks/useWebSocket', () => ({ useWebSocket: () => ({ send: vi.fn(() => true) }) }));
vi.mock('@/api/endpoints', () => ({ boardApi: { get: vi.fn(), bump: vi.fn() } }));
vi.mock('@/utils/sound', () => ({
  playNewOrderSound: vi.fn(),
  playAlertSound: vi.fn(),
  installAudioUnlock: vi.fn(() => () => undefined),
}));

const getBoard = vi.mocked(boardApi.get);
const bump = vi.mocked(boardApi.bump);

const item = (id: string, status: 'sent' | 'preparing' | 'ready' = 'preparing') => ({
  id,
  status,
  productName: 'Jelo',
  quantity: 1,
  modifiers: [],
});
const order = (id: string, items: ReturnType<typeof item>[], ready: string[] = []) =>
  ({
    orderId: id,
    orderNumber: id,
    status: 'sent',
    type: 'normal',
    elapsedSeconds: 0,
    items,
    readyItems: ready.map((r) => ({ ...item(r, 'ready'), readyAt: null })),
  }) as unknown as BoardOrder;
const board = (...orders: BoardOrder[]) =>
  ({ station: { id: 'st-1', code: 'K', name: 'Kuhinja' }, orders }) as BoardResponse;
const store = () => useKDSStore.getState();
const status = (orderId: string, itemId: string) =>
  store()
    .orders.find((o) => o.orderId === orderId)
    ?.items.find((i) => i.id === itemId)?.status;
const wsSnapshot = (b: BoardResponse) =>
  act(() => {
    window.dispatchEvent(
      new CustomEvent('kds:ws-message', { detail: { type: 'board:sync', payload: b } })
    );
  });

beforeEach(() => {
  vi.clearAllMocks();
  useSettingsStore.setState({ soundEnabled: false });
  store().clearStation();
});
afterEach(() => vi.useRealTimers());

describe('KDS state after reconnect', () => {
  it('a full snapshot replaces local state: no duplicates, closed orders disappear', () => {
    store().setStation({ id: 'st-1', locationId: 'loc-1' });
    store().setBoard(board(order('o1', [item('a')]), order('o2', [item('b')])));
    store().setBoard(board(order('o2', [item('b')]), order('o3', [item('c')])));
    expect(
      store()
        .orders.map((o) => o.orderId)
        .sort()
    ).toEqual(['o2', 'o3']);
  });

  it('the same snapshot delivered twice is idempotent and does not announce an order twice', () => {
    const events: unknown[] = [];
    const on = (e: Event) => events.push((e as CustomEvent).detail);
    window.addEventListener('kds:board-changed', on);
    store().setBoard(board(order('o1', [item('a')])));
    const dup = board(order('o1', [item('a')]), order('o2', [item('b')]));
    store().setBoard(dup);
    store().setBoard(dup);
    window.removeEventListener('kds:board-changed', on);
    expect(store().orders).toHaveLength(2);
    expect(store().orders.flatMap((o) => o.items)).toHaveLength(2);
    expect(events).toHaveLength(1); // only o2's first arrival
  });

  it('opening another station is a first load: its board is not announced as new orders', () => {
    const events: unknown[] = [];
    const on = (e: Event) => events.push((e as CustomEvent).detail);
    window.addEventListener('kds:board-changed', on);
    store().setStation({ id: 'st-1', locationId: 'loc-1' });
    store().setBoard(board(order('o1', [item('a')])));
    store().setStation({ id: 'st-2', locationId: 'loc-1' });
    // The old station's tickets are not shown under the new one while its board loads.
    expect(store().orders).toEqual([]);
    store().setBoard(board(order('o5', [item('e')]), order('o6', [item('f')])));
    window.removeEventListener('kds:board-changed', on);
    expect(events).toEqual([]);
  });

  it('re-selecting the same station keeps its board and still announces a real new order', () => {
    const events: unknown[] = [];
    const on = (e: Event) => events.push((e as CustomEvent).detail);
    window.addEventListener('kds:board-changed', on);
    store().setStation({ id: 'st-1', locationId: 'loc-1' });
    store().setBoard(board(order('o1', [item('a')])));
    store().setStation({ id: 'st-1', locationId: 'loc-1' });
    expect(store().orders).toHaveLength(1);
    store().setBoard(board(order('o1', [item('a')]), order('o2', [item('b')])));
    window.removeEventListener('kds:board-changed', on);
    expect(events).toHaveLength(1);
  });

  it('keeps an optimistic "ready" when a snapshot from before the bump lands before the confirmation', async () => {
    store().setBoard(board(order('o1', [item('a')])));
    let confirm!: () => void;
    bump.mockImplementation(() => new Promise((r) => (confirm = () => r({} as never))));
    let p!: Promise<void>;
    act(() => {
      p = store().bumpItem('o1', 'a', 'ready');
    });
    expect(status('o1', 'a')).toBe('ready');

    store().setBoard(board(order('o1', [item('a', 'preparing')]))); // server has not seen the bump yet
    expect(status('o1', 'a')).toBe('ready'); // mark not lost

    await act(async () => {
      confirm();
      await p;
    });
    // Confirmed; the next snapshot is the truth (item moved to the ready lane).
    store().setBoard(board(order('o1', [], ['a'])));
    expect(store().orders[0]!.items).toHaveLength(0);
    expect(store().orders[0]!.readyItems).toHaveLength(1);
    expect(store().bumpingIds).toEqual([]);
  });

  it('a failed bump does not overwrite a newer snapshot with the old status', async () => {
    store().setBoard(board(order('o1', [item('a', 'sent')])));
    let fail!: () => void;
    bump.mockImplementation(() => new Promise((_, rej) => (fail = () => rej(new Error('503')))));
    let p!: Promise<void>;
    act(() => {
      p = store().bumpItem('o1', 'a', 'preparing');
    });
    // Another device already started it; the snapshot says preparing and the bump then fails.
    store().setBoard(board(order('o1', [item('a', 'preparing')])));
    await act(async () => {
      fail();
      await p;
    });
    expect(status('o1', 'a')).toBe('preparing'); // not rolled back to 'sent'
    expect(store().bumpingIds).toEqual([]);
    expect(store().pendingBumps).toEqual({});
  });

  it('a failed bump still rolls back when nothing newer arrived', async () => {
    store().setBoard(board(order('o1', [item('a')])));
    bump.mockRejectedValueOnce(new Error('Network Error'));
    await act(async () => {
      await store().bumpItem('o1', 'a', 'ready');
    });
    expect(status('o1', 'a')).toBe('preparing');
  });

  it('a slow REST poll that started before a WS snapshot cannot overwrite it', async () => {
    store().setStation({ id: 'st-1', locationId: 'loc-1' });
    let resolvePoll!: (b: BoardResponse) => void;
    getBoard.mockImplementation(() => new Promise((r) => (resolvePoll = r)));
    renderHook(() => useBoardSync()); // initial fetch is now in flight

    wsSnapshot(board(order('o1', [item('a')]), order('o2', [item('b')]))); // newer, after reconnect
    await act(async () => {
      resolvePoll(board(order('o1', [item('a')]))); // older state, answered late
    });
    expect(
      store()
        .orders.map((o) => o.orderId)
        .sort()
    ).toEqual(['o1', 'o2']);
  });

  it('a REST poll that started after the WS snapshot is still applied', async () => {
    store().setStation({ id: 'st-1', locationId: 'loc-1' });
    getBoard.mockResolvedValue(board(order('o1', [item('a')])) as never);
    renderHook(() => useBoardSync());
    await act(async () => {});
    wsSnapshot(board(order('o1', [item('a')]), order('o2', [item('b')])));
    getBoard.mockResolvedValue(board(order('o2', [item('b')])) as never);
    vi.useFakeTimers();
    await act(async () => {
      window.dispatchEvent(
        new CustomEvent('kds:ws-message', { detail: { type: 'order:updated', payload: {} } })
      );
      await vi.advanceTimersByTimeAsync(400);
    });
    expect(store().orders.map((o) => o.orderId)).toEqual(['o2']);
  });
});
