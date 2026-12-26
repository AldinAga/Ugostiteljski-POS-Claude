import { beforeEach, describe, expect, it, vi } from 'vitest';
import { act, renderHook, waitFor } from '@testing-library/react';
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

describe('a bump whose result is unknown (504 KDS_BUMP_RESULT_UNKNOWN)', () => {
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
    });
    get.mockResolvedValue(board as never);
  });

  it('reads the board once more, right away, and not again', async () => {
    renderHook(() => useBoardSync());
    await waitFor(() => expect(get).toHaveBeenCalledTimes(1)); // the initial read

    bump.mockRejectedValue({
      response: { status: 504, data: { code: 'KDS_BUMP_RESULT_UNKNOWN', refreshBoard: true } },
    });
    await act(() => useKDSStore.getState().bumpItem('o1', 'i1', 'preparing'));
    await waitFor(() => expect(get).toHaveBeenCalledTimes(2));

    // The refreshed board arriving does not ask for another one: no loop.
    await act(async () => {
      await Promise.resolve();
    });
    expect(get).toHaveBeenCalledTimes(2);
  });
});
