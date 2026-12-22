import { describe, it, expect, vi, beforeEach } from 'vitest';
import { renderHook, act, waitFor } from '@testing-library/react';
import { useBoardSync } from './useBoardSync';
import { useKDSStore } from '@/stores/kdsStore';
import { boardApi } from '@/api/endpoints';

vi.mock('@/api/endpoints', () => ({
  boardApi: { get: vi.fn() },
}));

const useWebSocketMock = vi.fn();
vi.mock('@/hooks/useWebSocket', () => ({
  useWebSocket: (opts: unknown) => useWebSocketMock(opts),
}));

const useIntervalMock = vi.fn();
vi.mock('@/hooks/useInterval', () => ({
  useInterval: (cb: () => void, delay: number | null) => useIntervalMock(cb, delay),
}));

describe('useBoardSync', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    useKDSStore.setState({
      stationId: 'station-1',
      locationId: 'loc-1',
      wsConnected: false,
      isConnected: false,
      orders: [],
      lastUpdatedAt: null,
      bumpingIds: [],
      error: null,
    } as Partial<ReturnType<typeof useKDSStore.getState>>);
    (boardApi.get as ReturnType<typeof vi.fn>).mockResolvedValue({
      station: { id: 'station-1', code: 'K', name: 'Kuhinja' },
      orders: [],
    });
    useWebSocketMock.mockReturnValue({ send: vi.fn() });
  });

  it('fetches the board immediately for the active station/location', async () => {
    renderHook(() => useBoardSync());
    await waitFor(() => expect(boardApi.get).toHaveBeenCalledWith('loc-1', 'station-1'));
  });

  it('does nothing when no station/location is selected', () => {
    useKDSStore.setState({ stationId: null, locationId: null });
    renderHook(() => useBoardSync());
    expect(boardApi.get).not.toHaveBeenCalled();
    // Polling must be disabled (delay=null) rather than firing against nothing.
    expect(useIntervalMock).toHaveBeenLastCalledWith(expect.any(Function), null);
  });

  it('re-subscribes over WS on every open (reconnect recovery), with the current station/location', () => {
    renderHook(() => useBoardSync());
    const opts = useWebSocketMock.mock.calls[0]![0] as { onOpen: () => void };
    const { send } = useWebSocketMock.mock.results[0]!.value as { send: ReturnType<typeof vi.fn> };

    act(() => opts.onOpen());

    expect(send).toHaveBeenCalledWith('board:subscribe', {
      locationId: 'loc-1',
      stationId: 'station-1',
    });
  });

  it('subscribes a station picked before the cloud has answered (live only follows a frame)', () => {
    useKDSStore.setState({ stationId: null, locationId: null, wsConnected: false });
    renderHook(() => useBoardSync());
    const { send } = useWebSocketMock.mock.results[0]!.value as { send: ReturnType<typeof vi.fn> };
    expect(send).not.toHaveBeenCalled();

    act(() => {
      useKDSStore.setState({ stationId: 'station-2', locationId: 'loc-1' });
    });

    expect(send).toHaveBeenCalledWith('board:subscribe', {
      locationId: 'loc-1',
      stationId: 'station-2',
    });
  });

  it('sends one board:subscribe per connect, not a second one when the board turns live', () => {
    renderHook(() => useBoardSync());
    const opts = useWebSocketMock.mock.calls[0]![0] as { onOpen: () => void };
    const { send } = useWebSocketMock.mock.results[0]!.value as { send: ReturnType<typeof vi.fn> };
    send.mockClear(); // the mount-time attempt (socket not open yet in real life)

    act(() => opts.onOpen());
    act(() => {
      useKDSStore.setState({ wsConnected: true });
    });

    expect(send.mock.calls.filter(([type]) => type === 'board:subscribe')).toHaveLength(1);
  });

  it("polls fast while the WS is down, and slowly once it's connected (safety-net cadence)", () => {
    useKDSStore.setState({ wsConnected: false });
    renderHook(() => useBoardSync());
    expect(useIntervalMock).toHaveBeenLastCalledWith(expect.any(Function), 3000);

    act(() => {
      useKDSStore.setState({ wsConnected: true });
    });
    expect(useIntervalMock).toHaveBeenLastCalledWith(expect.any(Function), 5000);
  });

  const boardWith = (...ids: string[]) => ({
    station: { id: 'station-1', code: 'K', name: 'Kuhinja' },
    orders: ids.map((id) => ({
      orderId: id,
      orderNumber: id,
      status: 'sent',
      type: 'normal',
      elapsedSeconds: 5,
      items: [],
    })),
  });

  it('keeps the last orders but drops "live" when the poll fails and the WS is down', async () => {
    const get = boardApi.get as ReturnType<typeof vi.fn>;
    get.mockResolvedValueOnce(boardWith('o1'));
    renderHook(() => useBoardSync());
    await waitFor(() => expect(useKDSStore.getState().isConnected).toBe(true));
    const syncedAt = useKDSStore.getState().lastUpdatedAt;

    get.mockRejectedValue(new Error('gateway unreachable'));
    const tick = useIntervalMock.mock.calls.at(-1)![0] as () => void;
    await act(async () => tick());

    const s = useKDSStore.getState();
    expect(s.orders.map((o) => o.orderId)).toEqual(['o1']);
    expect(s.lastUpdatedAt).toBe(syncedAt); // stale data keeps its real age
    expect(s.error).toBe('Nema veze sa serverom.');
    // Otherwise the header keeps saying "Povezano" over a board nobody can refresh.
    expect(s.isConnected).toBe(false);
  });

  it('says "Nema veze sa oblakom" for a gateway 503 and keeps the generic text for other errors', async () => {
    const get = boardApi.get as ReturnType<typeof vi.fn>;
    get.mockRejectedValue({ response: { status: 503, data: 'Service Unavailable' } });
    renderHook(() => useBoardSync());
    await waitFor(() => expect(useKDSStore.getState().error).toMatch(/^Nema veze sa oblakom/));
    get.mockRejectedValue({ response: { status: 500, data: {} } });
    const tick = useIntervalMock.mock.calls.at(-1)![0] as () => void;
    await act(async () => tick());
    expect(useKDSStore.getState().error).toMatch(/Nije moguće učitati/);
  });

  it('does not flag offline for a failed safety-net poll while the WS is delivering', async () => {
    const get = boardApi.get as ReturnType<typeof vi.fn>;
    get.mockResolvedValueOnce(boardWith('o1'));
    renderHook(() => useBoardSync());
    await waitFor(() => expect(useKDSStore.getState().isConnected).toBe(true));
    act(() => useKDSStore.setState({ wsConnected: true }));

    get.mockRejectedValue(new Error('rest hiccup'));
    const tick = useIntervalMock.mock.calls.at(-1)![0] as () => void;
    await act(async () => tick());

    expect(useKDSStore.getState().isConnected).toBe(true);
  });

  it('replaces the board with the full snapshot after a reconnect (no lost or duplicated orders)', async () => {
    renderHook(() => useBoardSync());
    await waitFor(() => expect(boardApi.get).toHaveBeenCalled());
    const push = (board: unknown) =>
      act(() => {
        window.dispatchEvent(
          new CustomEvent('kds:ws-message', { detail: { type: 'board:sync', payload: board } })
        );
      });

    push(boardWith('o1', 'o2'));
    // Connection drops; o2 is bumped away and o3 arrives while we are blind.
    act(() => useKDSStore.setState({ wsConnected: false, isConnected: false }));
    push(boardWith('o1', 'o3', 'o4'));

    const ids = useKDSStore.getState().orders.map((o) => o.orderId);
    expect(ids.sort()).toEqual(['o1', 'o3', 'o4']);
    expect(useKDSStore.getState().isConnected).toBe(true);
  });

  it('applies an incoming board:sync WS message to the store', async () => {
    renderHook(() => useBoardSync());
    await waitFor(() => expect(boardApi.get).toHaveBeenCalled());

    const board = {
      station: { id: 'station-1', code: 'K', name: 'Kuhinja' },
      orders: [
        {
          orderId: 'o1',
          orderNumber: 1,
          status: 'sent',
          type: 'normal',
          elapsedSeconds: 5,
          items: [],
        },
      ],
    };

    act(() => {
      window.dispatchEvent(
        new CustomEvent('kds:ws-message', { detail: { type: 'board:sync', payload: board } })
      );
    });

    expect(useKDSStore.getState().orders).toHaveLength(1);
    expect(useKDSStore.getState().orders[0]!.orderId).toBe('o1');
  });
});
