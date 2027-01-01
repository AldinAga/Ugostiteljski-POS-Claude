import { beforeEach, describe, expect, it, vi } from 'vitest';
import { act, renderHook, waitFor } from '@testing-library/react';
import { AxiosError } from 'axios';
import { useBoardSync } from './useBoardSync';
import { useKDSStore } from '@/stores/kdsStore';
import { boardApi } from '@/api/endpoints';

vi.mock('@/api/endpoints', () => ({
  boardApi: { get: vi.fn(), bump: vi.fn(), recall: vi.fn() },
}));
vi.mock('@/hooks/useWebSocket', () => ({ useWebSocket: () => ({ send: vi.fn() }) }));
// No timers: only the initial read and the refresh the store asks for may call the board.
vi.mock('@/hooks/useInterval', () => ({ useInterval: () => {} }));

const get = vi.mocked(boardApi.get);
const bump = vi.mocked(boardApi.bump);
const order = {
  orderId: 'o1',
  type: 'normal',
  elapsedSeconds: 0,
  readyItems: [],
  items: [{ id: 'i1', status: 'sent', elapsedSeconds: 0 }],
};
const board = { station: { id: 's1', code: 'K', name: 'K' }, orders: [order] };

describe('a kitchen action whose response was lost', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    useKDSStore.setState({
      stationId: 's1',
      locationId: 'l1',
      orders: [order as never],
      bumpingIds: [],
      pendingBumps: {},
      queuedBumps: {},
      licenceLocked: null,
      boardRefreshSeq: 0,
      bumpOutcomeUnknownAt: null,
      recallFailedNotice: null,
    });
    get.mockResolvedValue(board as never);
  });

  it.each([
    ['tagged 504', { response: { status: 504, data: { code: 'KDS_BUMP_RESULT_UNKNOWN' } } }],
    ['plain 504', { response: { status: 504 } }],
    ['timeout', new AxiosError('timeout', 'ECONNABORTED')],
    ['dropped connection', new AxiosError('Network Error', 'ERR_NETWORK')],
  ])('uses one fresh board read to resolve a bump after %s', async (_, error) => {
    renderHook(() => useBoardSync());
    await waitFor(() => expect(get).toHaveBeenCalledTimes(1)); // the initial read

    let resolveBoard!: (snapshot: Awaited<ReturnType<typeof boardApi.get>>) => void;
    get.mockReturnValueOnce(new Promise((resolve) => (resolveBoard = resolve)));
    bump.mockRejectedValueOnce(error);
    await act(() => useKDSStore.getState().bumpItem('o1', 'i1', 'preparing'));
    await waitFor(() => expect(get).toHaveBeenCalledTimes(2));

    const pending = useKDSStore.getState();
    expect(pending.bumpOutcomeUnknownAt).not.toBeNull();
    expect(pending.recallFailedNotice).toBeNull();
    expect(pending.orders[0]?.items[0]?.status).toBe('sent');

    const applied = { ...order, items: [{ ...order.items[0], status: 'preparing' }] };
    await act(async () => resolveBoard({ ...board, orders: [applied] } as never));
    expect(useKDSStore.getState().orders[0]?.items[0]?.status).toBe('preparing');
    expect(get).toHaveBeenCalledTimes(2);
    expect(bump).toHaveBeenCalledTimes(1);
  });

  it('keeps the forced reread when a stale socket snapshot arrives before its answer', async () => {
    renderHook(() => useBoardSync());
    await waitFor(() => expect(get).toHaveBeenCalledTimes(1));

    let resolveBoard!: (snapshot: Awaited<ReturnType<typeof boardApi.get>>) => void;
    get.mockReturnValueOnce(new Promise((resolve) => (resolveBoard = resolve)));
    bump.mockRejectedValueOnce({ response: { status: 504 } });
    await act(() => useKDSStore.getState().bumpItem('o1', 'i1', 'preparing'));
    expect(get).toHaveBeenCalledTimes(2);

    act(() => {
      window.dispatchEvent(
        new CustomEvent('kds:ws-message', { detail: { type: 'board:sync', payload: board } })
      );
    });
    const applied = { ...order, items: [{ ...order.items[0], status: 'preparing' }] };
    await act(async () => resolveBoard({ ...board, orders: [applied] } as never));
    expect(useKDSStore.getState().orders[0]?.items[0]?.status).toBe('preparing');
    expect(get).toHaveBeenCalledTimes(2);

    act(() => {
      window.dispatchEvent(
        new CustomEvent('kds:ws-message', {
          detail: { type: 'board:sync', payload: { ...board, orders: [] } },
        })
      );
    });
    expect(useKDSStore.getState().orders).toEqual([]);
  });

  it('ignores an older read that arrives after the action has been reconciled', async () => {
    let resolveOldBoard!: (snapshot: Awaited<ReturnType<typeof boardApi.get>>) => void;
    const applied = { ...order, items: [{ ...order.items[0], status: 'preparing' }] };
    get
      .mockReturnValueOnce(new Promise((resolve) => (resolveOldBoard = resolve)))
      .mockResolvedValueOnce({ ...board, orders: [applied] } as never);
    bump.mockRejectedValueOnce({ response: { status: 504 } });
    renderHook(() => useBoardSync());
    await waitFor(() => expect(get).toHaveBeenCalledTimes(1));

    await act(() => useKDSStore.getState().bumpItem('o1', 'i1', 'preparing'));
    await waitFor(() =>
      expect(useKDSStore.getState().orders[0]?.items[0]?.status).toBe('preparing')
    );
    expect(get).toHaveBeenCalledTimes(2);

    await act(async () => resolveOldBoard(board as never));
    expect(useKDSStore.getState().orders[0]?.items[0]?.status).toBe('preparing');
  });
});
