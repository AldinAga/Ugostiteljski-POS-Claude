import { describe, it, expect, vi, beforeEach } from 'vitest';
import { renderHook } from '@testing-library/react';
import { act } from 'react';
import { useBoardSync } from './useBoardSync';
import { useKDSStore } from '@/stores/kdsStore';
import { useSettingsStore } from '@/stores/settingsStore';
import { playNewOrderSound, playAlertSound } from '@/utils/sound';
import type { BoardOrder, BoardResponse } from '@/types/kds';

vi.mock('@/api/endpoints', () => ({
  boardApi: { get: vi.fn().mockResolvedValue({ station: null, orders: [] }) },
}));
vi.mock('@/hooks/useWebSocket', () => ({ useWebSocket: () => ({ send: vi.fn() }) }));
vi.mock('@/hooks/useInterval', () => ({ useInterval: () => undefined }));
vi.mock('@/utils/sound', () => ({
  playNewOrderSound: vi.fn(),
  playAlertSound: vi.fn(),
  installAudioUnlock: vi.fn(() => () => undefined),
}));

const order = (id: string) =>
  ({ orderId: id, orderNumber: id, items: [] }) as unknown as BoardOrder;
const board = (...ids: string[]) =>
  ({ station: null, orders: ids.map(order) }) as unknown as BoardResponse;

describe('useBoardSync new-order sound', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    useSettingsStore.setState({ soundEnabled: true });
    useKDSStore.setState({
      stationId: 's1',
      locationId: 'l1',
      orders: [],
      lastUpdatedAt: null,
    } as Partial<ReturnType<typeof useKDSStore.getState>>);
  });

  it('beeps once for a new ticket, not for the initial load and not for every poll', () => {
    renderHook(() => useBoardSync());
    const { setBoard } = useKDSStore.getState();

    act(() => setBoard(board('a'))); // first load: existing tickets are not "new"
    expect(playNewOrderSound).not.toHaveBeenCalled();

    act(() => setBoard(board('a'))); // polling returns the same board
    act(() => setBoard(board('a')));
    expect(playNewOrderSound).not.toHaveBeenCalled();

    act(() => setBoard(board('a', 'b'))); // a genuinely new ticket
    expect(playNewOrderSound).toHaveBeenCalledTimes(1);

    act(() => setBoard(board('a', 'b'))); // and the next poll stays quiet
    expect(playNewOrderSound).toHaveBeenCalledTimes(1);
  });

  it('beeps and announces tickets that arrived while the link was down, once, when the board is back', () => {
    const seen: number[] = [];
    const on = (e: Event) =>
      seen.push((e as CustomEvent<{ incoming: unknown[] }>).detail.incoming.length);
    window.addEventListener('kds:board-changed', on);
    renderHook(() => useBoardSync());
    const { setBoard } = useKDSStore.getState();

    act(() => setBoard(board('a')));
    // The link drops: the screen keeps its stale board and says so; nothing new can arrive.
    act(() => useKDSStore.setState({ isConnected: false, readFailed: true }));
    expect(playNewOrderSound).not.toHaveBeenCalled();

    // Two tickets were sent meanwhile; the first snapshot after the outage carries both.
    act(() => setBoard(board('a', 'b', 'c')));
    window.removeEventListener('kds:board-changed', on);
    expect(playNewOrderSound).toHaveBeenCalledTimes(1);
    expect(seen).toEqual([2]);

    act(() => setBoard(board('a', 'b', 'c')));
    expect(playNewOrderSound).toHaveBeenCalledTimes(1);
  });

  it('is completely silent when the sound switch is off', () => {
    useSettingsStore.setState({ soundEnabled: false });
    renderHook(() => useBoardSync());
    const { setBoard } = useKDSStore.getState();

    act(() => setBoard(board('a')));
    act(() => setBoard(board('a', 'b')));

    expect(playNewOrderSound).not.toHaveBeenCalled();
    expect(playAlertSound).not.toHaveBeenCalled();
  });
});
