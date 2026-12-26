import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, renderHook } from '@testing-library/react';
import { useBoardSync } from './useBoardSync';
import { useKDSStore } from '@/stores/kdsStore';
import { boardApi } from '@/api/endpoints';

// Real useWebSocket + real ticket fetch; only fetch (cloud down: the proxy answers 500) and the
// REST board read are faked.
vi.mock('@/api/endpoints', () => ({ boardApi: { get: vi.fn() } }));

const fetchMock = vi.fn();

beforeEach(() => {
  vi.useFakeTimers();
  vi.stubEnv('VITE_SERVED_BY_GATEWAY', '1');
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
  fetchMock.mockReset();
  fetchMock.mockImplementation(
    async () => new Response(JSON.stringify({ message: 'ECONNREFUSED' }), { status: 500 })
  );
  vi.stubGlobal('fetch', fetchMock);
  vi.mocked(boardApi.get).mockReset();
  vi.mocked(boardApi.get).mockResolvedValue({
    station: { id: 's1', code: 'K', name: 'Kuhinja' },
    orders: [],
  } as never);
  useKDSStore.setState({
    stationId: 's1',
    locationId: 'l1',
    wsConnected: false,
    isConnected: false,
    orders: [],
    lastUpdatedAt: null,
    error: null,
  } as never);
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('a failing ws-ticket (cloud down)', () => {
  it('falls back to polling quietly, with a bounded number of ticket requests', async () => {
    renderHook(() => useBoardSync());
    await act(async () => {
      await vi.advanceTimersByTimeAsync(60_000);
    });

    const tickets = fetchMock.mock.calls.filter(([url]) => String(url).includes('ws-ticket'));
    expect(tickets.length).toBeGreaterThan(0);
    // Backoff 3 s doubling to a 30 s cap: a handful in a minute, never a tight loop.
    expect(tickets.length).toBeLessThanOrEqual(8);
    // The 3 s poll keeps going the whole time.
    expect(vi.mocked(boardApi.get).mock.calls.length).toBeGreaterThanOrEqual(15);
    // Nothing is shown for the ticket failure.
    expect(useKDSStore.getState().error).toBeNull();
  });
});
