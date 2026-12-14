import { act, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { expoApi } from '@/api/endpoints';
import { EXPO_POLL_INTERVAL_MS, useExpoSync } from './useExpoSync';

vi.mock('@/api/endpoints', () => ({ expoApi: { get: vi.fn() } }));

const get = vi.mocked(expoApi.get);
const feed = (...ids: string[]) => ({ orders: ids.map((orderId) => ({ orderId })) }) as never;

async function tick() {
  await act(async () => {
    vi.advanceTimersByTime(EXPO_POLL_INTERVAL_MS);
    await Promise.resolve();
  });
}

beforeEach(() => {
  vi.useFakeTimers();
  get.mockReset();
});
afterEach(() => vi.useRealTimers());

describe('useExpoSync', () => {
  it('keeps the last good orders and their timestamp while polls fail, then recovers', async () => {
    get.mockResolvedValueOnce(feed('A', 'B'));
    const { result } = renderHook(() => useExpoSync('loc-1'));
    await act(async () => Promise.resolve());
    const okAt = result.current.lastUpdatedAt;
    expect(okAt).not.toBeNull();

    get.mockRejectedValue(new Error('down'));
    await tick();
    await tick();
    expect(result.current.error).toBe('Nema veze sa serverom.');
    expect(result.current.orders).toHaveLength(2);
    // The timestamp is what lets the screen say how old the data is; it must not move on failure.
    expect(result.current.lastUpdatedAt).toBe(okAt);

    get.mockResolvedValue(feed('B', 'C'));
    await tick();
    expect(result.current.error).toBeNull();
    expect(result.current.orders.map((o) => o.orderId)).toEqual(['B', 'C']);
    expect(result.current.lastUpdatedAt).toBeGreaterThan(okAt!);
  });

  it('does not start a second request while one is in flight', async () => {
    get.mockImplementation(() => new Promise(() => {}));
    renderHook(() => useExpoSync('loc-1'));
    await tick();
    await tick();
    expect(get).toHaveBeenCalledTimes(1);
  });

  it('stops polling after unmount and ignores a late response', async () => {
    let resolve!: (v: never) => void;
    get.mockImplementation(() => new Promise((r) => (resolve = r as typeof resolve)));
    const { result, unmount } = renderHook(() => useExpoSync('loc-1'));
    unmount();
    await act(async () => {
      resolve(feed('A'));
      await Promise.resolve();
    });
    await tick();
    expect(get).toHaveBeenCalledTimes(1);
    expect(result.current.orders).toEqual([]);
  });
});
