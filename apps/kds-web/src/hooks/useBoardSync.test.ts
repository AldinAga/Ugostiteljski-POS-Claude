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
