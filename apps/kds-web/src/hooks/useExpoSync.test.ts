import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { renderHook, act } from '@testing-library/react';
import { useExpoSync } from './useExpoSync';
import { expoApi } from '@/api/endpoints';
import { saveBoardCache } from '@/utils/boardCache';
import type { ExpoOrder } from '@/types/kds';

vi.mock('@/api/endpoints', () => ({ expoApi: { get: vi.fn() } }));
vi.mock('@/utils/boardCache', async (orig) => ({
  ...(await orig<typeof import('@/utils/boardCache')>()),
  saveBoardCache: vi.fn(),
}));

const get = vi.mocked(expoApi.get);
const order = (id: string): ExpoOrder => ({
  orderId: id,
  orderNumber: id,
  status: 'open',
  tableId: null,
  tableName: null,
  areaName: null,
  stations: [],
  overallState: 'QUEUED',
  allReady: false,
  oldestQueuedAt: '2026-12-08T10:00:00Z',
  allReadyAt: null,
});

describe('useExpoSync', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    get.mockReset();
    vi.mocked(saveBoardCache).mockClear();
  });
  afterEach(() => vi.useRealTimers());

  it('fills orders on first fetch', async () => {
    get.mockResolvedValue({ orders: [order('a')] });
    const { result } = renderHook(() => useExpoSync('loc-1'));
    expect(result.current.loading).toBe(true);
    await act(async () => {});
    expect(get).toHaveBeenCalledWith('loc-1');
    expect(result.current.orders).toEqual([order('a')]);
    expect(result.current.loading).toBe(false);
    expect(result.current.lastUpdatedAt).not.toBeNull();
  });

  it('a gateway answer from its own rows is marked as such, and a later live answer clears the mark', async () => {
    get
      .mockResolvedValueOnce({ orders: [order('a')], source: 'local', cloudOrdersHidden: true })
      .mockResolvedValueOnce({ orders: [order('a'), order('q')] });
    const { result } = renderHook(() => useExpoSync('loc-1'));
    await act(async () => {});
    expect(result.current.localOnly).toBe(true);
    // A partial local view must never replace the saved snapshot of the whole one.
    expect(saveBoardCache).not.toHaveBeenCalled();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(3000);
    });
    expect(result.current.localOnly).toBe(false);
    expect(result.current.orders).toHaveLength(2);
    expect(saveBoardCache).toHaveBeenCalledTimes(1); // the live answer is saved
  });

  it('refreshes after 3000 ms', async () => {
    get
      .mockResolvedValueOnce({ orders: [order('a')] })
      .mockResolvedValueOnce({ orders: [order('b')] });
    const { result } = renderHook(() => useExpoSync('loc-1'));
    await act(async () => {});
    await act(async () => {
      await vi.advanceTimersByTimeAsync(3000);
    });
    expect(get).toHaveBeenCalledTimes(2);
    expect(result.current.orders).toEqual([order('b')]);
  });

  it('keeps old orders on failure, sets error, clears it on success', async () => {
    get
      .mockResolvedValueOnce({ orders: [order('a')] })
      .mockRejectedValueOnce(new Error('down'))
      .mockResolvedValueOnce({ orders: [order('c')] });
    const { result } = renderHook(() => useExpoSync('loc-1'));
    await act(async () => {});
    await act(async () => {
      await vi.advanceTimersByTimeAsync(3000);
    });
    expect(result.current.orders).toEqual([order('a')]);
    expect(result.current.error).toBe('Nema veze sa serverom.');
    await act(async () => {
      await vi.advanceTimersByTimeAsync(3000);
    });
    expect(result.current.error).toBeNull();
    expect(result.current.orders).toEqual([order('c')]);
  });

  it('skips a tick while a request is pending, then fetches again', async () => {
    let resolve!: (v: { orders: ExpoOrder[] }) => void;
    get.mockReturnValueOnce(new Promise((r) => (resolve = r)));
    get.mockResolvedValue({ orders: [order('n')] });
    renderHook(() => useExpoSync('loc-1'));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(3000);
      await vi.advanceTimersByTimeAsync(3000);
    });
    expect(get).toHaveBeenCalledTimes(1);
    await act(async () => resolve({ orders: [order('a')] }));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(3000);
    });
    expect(get).toHaveBeenCalledTimes(2);
  });

  it('shows the cloud-unreachable message for a 503, the fallback for a plain error', async () => {
    get.mockRejectedValueOnce({ response: { status: 503, data: { code: 'X' } } });
    const { result } = renderHook(() => useExpoSync('loc-1'));
    await act(async () => {});
    expect(result.current.error).toBe(
      'Nema veze sa oblakom. Porudžbine se prikazuju čim se internet vrati.'
    );
    get.mockRejectedValueOnce(new Error('boom'));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(3000);
    });
    expect(result.current.error).toBe('Nema veze sa serverom.');
  });

  it('makes no request without a locationId', async () => {
    const { result } = renderHook(() => useExpoSync(null));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(10000);
    });
    expect(get).not.toHaveBeenCalled();
    expect(result.current.loading).toBe(false);
  });

  it('ignores a response that resolves after locationId became null', async () => {
    let resolve!: (v: { orders: ExpoOrder[] }) => void;
    get.mockReturnValue(new Promise((r) => (resolve = r)));
    const { result, rerender } = renderHook(({ id }) => useExpoSync(id), {
      initialProps: { id: 'loc-1' as string | null },
    });
    rerender({ id: null });
    await act(async () => resolve({ orders: [order('x')] }));
    expect(result.current.orders).toEqual([]);
    expect(result.current.lastUpdatedAt).toBeNull();
    expect(result.current.error).toBeNull();
  });

  it('does not throw when a response resolves after unmount (smoke only)', async () => {
    let resolve!: (v: { orders: ExpoOrder[] }) => void;
    get.mockReturnValue(new Promise((r) => (resolve = r)));
    const { unmount } = renderHook(() => useExpoSync('loc-1'));
    unmount();
    await act(async () => resolve({ orders: [order('x')] }));
  });

  it('first failed poll sets error, leaves orders empty and loading false', async () => {
    get.mockRejectedValue(new Error('down'));
    const { result } = renderHook(() => useExpoSync('loc-1'));
    await act(async () => {});
    expect(result.current.error).toBe('Nema veze sa serverom.');
    expect(result.current.orders).toEqual([]);
    expect(result.current.loading).toBe(false);
  });

  it('keeps lastUpdatedAt after a failed later poll', async () => {
    get.mockResolvedValueOnce({ orders: [order('a')] }).mockRejectedValueOnce(new Error('down'));
    const { result } = renderHook(() => useExpoSync('loc-1'));
    await act(async () => {});
    const t = result.current.lastUpdatedAt;
    expect(t).not.toBeNull();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(3000);
    });
    expect(result.current.error).not.toBeNull();
    expect(result.current.lastUpdatedAt).toBe(t);
  });

  it('ignores a stale response after locationId changed', async () => {
    let resolveOld!: (v: { orders: ExpoOrder[] }) => void;
    get.mockReturnValueOnce(new Promise((r) => (resolveOld = r)));
    get.mockResolvedValueOnce({ orders: [order('new')] });
    const { result, rerender } = renderHook(({ id }) => useExpoSync(id), {
      initialProps: { id: 'loc-1' },
    });
    rerender({ id: 'loc-2' });
    await act(async () => {});
    await act(async () => resolveOld({ orders: [order('old')] }));
    expect(result.current.orders).toEqual([order('new')]);
  });
});
