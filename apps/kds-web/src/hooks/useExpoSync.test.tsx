import { act, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { expoApi } from '@/api/endpoints';
import { EXPO_POLL_INTERVAL_MS, useExpoSync } from './useExpoSync';
import { useKDSStore } from '@/stores/kdsStore';
import { useAuthStore } from '@/stores/authStore';
import { LICENCE_LOCK_POLL_INTERVAL_MS } from '@/utils/licenceLock';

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
afterEach(() => {
  vi.useRealTimers();
  localStorage.clear();
});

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

describe('useExpoSync under the licence lock (402)', () => {
  const refused = (code = 'subscription_expired') => ({
    response: { status: 402, data: { statusCode: 402, message: 'x', code } },
  });

  beforeEach(() => {
    localStorage.clear();
    useKDSStore.setState({ licenceLocked: null });
    useAuthStore.setState({ user: null });
  });

  const gatewayRefused = (data: Record<string, unknown>) => ({ response: { status: 423, data } });
  const slowPoll = () =>
    act(async () => {
      vi.advanceTimersByTime(LICENCE_LOCK_POLL_INTERVAL_MS);
      await Promise.resolve();
    });

  describe('gateway lock vs cloud lock', () => {
    beforeEach(() => useKDSStore.setState({ licenceLockFromGateway: false, stationMounts: 0 }));

    it("a gateway block lifts on the gateway's next served read and shows its orders", async () => {
      get.mockRejectedValueOnce(
        gatewayRefused({ error: 'Locked', reasonCode: 'ENTITLEMENT_SUSPENDED' })
      );
      const { result } = renderHook(() => useExpoSync('loc-1'));
      await act(async () => Promise.resolve());
      expect(useKDSStore.getState().licenceLocked).toBe('blocked');
      expect(useKDSStore.getState().licenceLockFromGateway).toBe(true);

      get.mockResolvedValue(feed('A'));
      await slowPoll();
      expect(useKDSStore.getState().licenceLocked).toBeNull();
      expect(result.current.orders.map((o) => o.orderId)).toEqual(['A']);
    });

    it('a cloud block (402) stays after a served read; the status read decides', async () => {
      get.mockRejectedValueOnce(refused('licence_blocked'));
      const { result } = renderHook(() => useExpoSync('loc-1'));
      await act(async () => Promise.resolve());
      expect(useKDSStore.getState().licenceLocked).toBe('blocked');

      get.mockResolvedValue(feed('A'));
      await slowPoll();
      expect(useKDSStore.getState().licenceLocked).toBe('blocked');
      expect(result.current.orders).toEqual([]);
    });

    // No plainExpiry, as a gateway before #416 sends it for a cancelled subscription: only the
    // KDS_LICENCE_LOCKED code makes this a block (the reasonCode alone reads as an expiry).
    it('the KDS gate 423 blocks by its code, hides the saved snapshot, and lifts once served', async () => {
      useAuthStore.setState({ user: { tenantId: 't1' } as never });
      get.mockResolvedValueOnce(feed('A'));
      const first = renderHook(() => useExpoSync('loc-1'));
      await act(async () => Promise.resolve());
      first.unmount();

      get.mockRejectedValueOnce(
        gatewayRefused({
          statusCode: 423,
          code: 'KDS_LICENCE_LOCKED',
          message: 'x',
          reasonCode: 'ENTITLEMENT_EXPIRED',
        })
      );
      const { result } = renderHook(() => useExpoSync('loc-1'));
      await act(async () => Promise.resolve());
      expect(useKDSStore.getState().licenceLocked).toBe('blocked');
      expect(useKDSStore.getState().licenceLockFromGateway).toBe(true);
      expect(result.current.orders).toEqual([]);
      expect(result.current.cachedAt).toBeNull();

      get.mockResolvedValue(feed('B'));
      await slowPoll();
      expect(useKDSStore.getState().licenceLocked).toBeNull();
      expect(result.current.orders.map((o) => o.orderId)).toEqual(['B']);
    });

    it("the generic 423's expired does not soften a gateway block", async () => {
      useKDSStore.getState().lockLicence('blocked', true);
      get.mockRejectedValue(gatewayRefused({ error: 'Locked', reasonCode: 'ENTITLEMENT_EXPIRED' }));
      renderHook(() => useExpoSync('loc-1'));
      await act(async () => Promise.resolve());
      expect(useKDSStore.getState().licenceLocked).toBe('blocked');
      expect(useKDSStore.getState().licenceLockFromGateway).toBe(true);
    });
  });

  it('keeps the orders, raises the licence banner instead of "Nema veze", and slows to 60 s', async () => {
    get.mockResolvedValueOnce(feed('A'));
    const { result } = renderHook(() => useExpoSync('loc-1'));
    await act(async () => Promise.resolve());

    get.mockRejectedValue(refused());
    await tick();
    expect(useKDSStore.getState().licenceLocked).toBe('expired');
    expect(result.current.error).toBeNull();
    expect(result.current.refused).toBe(true);
    expect(result.current.orders.map((o) => o.orderId)).toEqual(['A']);

    // No 3 s retry storm against a cloud that answers 402 to everything.
    const calls = get.mock.calls.length;
    await tick();
    await tick();
    expect(get).toHaveBeenCalledTimes(calls);
    await act(async () => {
      vi.advanceTimersByTime(LICENCE_LOCK_POLL_INTERVAL_MS);
      await Promise.resolve();
    });
    expect(get).toHaveBeenCalledTimes(calls + 1);
  });

  it('a real outage after the lock brings the chip and the 3 s poll back', async () => {
    get.mockRejectedValue(refused());
    const { result } = renderHook(() => useExpoSync('loc-1'));
    await act(async () => Promise.resolve());
    expect(result.current.refused).toBe(true);

    get.mockRejectedValue(new Error('Network Error'));
    await act(async () => {
      vi.advanceTimersByTime(LICENCE_LOCK_POLL_INTERVAL_MS);
      await Promise.resolve();
    });
    expect(result.current.refused).toBe(false);
    expect(result.current.error).not.toBeNull();
    const calls = get.mock.calls.length;
    await tick();
    expect(get).toHaveBeenCalledTimes(calls + 1);
  });

  it('after a restart shows the last saved snapshot, labelled, when the read is refused', async () => {
    useAuthStore.setState({ user: { tenantId: 't1' } as never });
    get.mockResolvedValueOnce(feed('A', 'B'));
    const first = renderHook(() => useExpoSync('loc-1'));
    await act(async () => Promise.resolve());
    first.unmount();

    get.mockRejectedValue(refused());
    const { result } = renderHook(() => useExpoSync('loc-1'));
    await act(async () => Promise.resolve());
    expect(result.current.orders.map((o) => o.orderId)).toEqual(['A', 'B']);
    expect(result.current.cachedAt).not.toBeNull();
    expect(result.current.lastUpdatedAt).toBeNull();

    get.mockResolvedValue(feed('C'));
    await act(async () => {
      vi.advanceTimersByTime(LICENCE_LOCK_POLL_INTERVAL_MS);
      await Promise.resolve();
    });
    expect(result.current.orders.map((o) => o.orderId)).toEqual(['C']);
    expect(result.current.cachedAt).toBeNull();
  });

  const hardLocks = [
    ['licence_blocked', 'blocked'],
    ['no_entitlement', 'none'],
  ] as const;

  it.each(hardLocks)(
    'a 402 %s (lock %s) does not bring back the saved snapshot',
    async (code, lock) => {
      useAuthStore.setState({ user: { tenantId: 't1' } as never });
      get.mockResolvedValueOnce(feed('A'));
      const first = renderHook(() => useExpoSync('loc-1'));
      await act(async () => Promise.resolve());
      first.unmount();

      get.mockRejectedValue(refused(code));
      const { result } = renderHook(() => useExpoSync('loc-1'));
      await act(async () => Promise.resolve());
      expect(useKDSStore.getState().licenceLocked).toBe(lock);
      expect(result.current.orders).toEqual([]);
      expect(result.current.cachedAt).toBeNull();
    }
  );

  it.each(hardLocks.map(([, lock]) => lock))(
    'under a %s lock an outage brings back no snapshot, even one written past the store',
    async (lock) => {
      useAuthStore.setState({ user: { tenantId: 't1' } as never });
      get.mockResolvedValueOnce(feed('A'));
      const first = renderHook(() => useExpoSync('loc-1'));
      await act(async () => Promise.resolve());
      first.unmount();

      useKDSStore.setState({ licenceLocked: lock });
      get.mockRejectedValue(new Error('Network Error'));
      const { result } = renderHook(() => useExpoSync('loc-1'));
      await act(async () => Promise.resolve());
      expect(result.current.orders).toEqual([]);
      expect(result.current.cachedAt).toBeNull();
    }
  );

  it.each(hardLocks)(
    'a 402 %s (lock %s) hides the orders it had, stays hidden on a served poll, and returns once lifted',
    async (code, lock) => {
      useAuthStore.setState({ user: { tenantId: 't1' } as never });
      get.mockResolvedValueOnce(feed('A'));
      const { result } = renderHook(() => useExpoSync('loc-1'));
      await act(async () => Promise.resolve());
      expect(result.current.orders.map((o) => o.orderId)).toEqual(['A']);

      get.mockRejectedValue(refused(code));
      await tick();
      expect(useKDSStore.getState().licenceLocked).toBe(lock);
      expect(result.current.orders).toEqual([]);
      expect(result.current.lastUpdatedAt).toBeNull();
      expect(localStorage.length).toBe(0);

      // The cloud serves a read while the lock still says blocked: nothing shown, nothing saved.
      get.mockResolvedValue(feed('B'));
      await act(async () => {
        vi.advanceTimersByTime(LICENCE_LOCK_POLL_INTERVAL_MS);
        await Promise.resolve();
      });
      expect(result.current.orders).toEqual([]);
      expect(localStorage.length).toBe(0);

      // The status lifted the lock: read at once, no poll interval passes.
      const calls = get.mock.calls.length;
      await act(async () => {
        useKDSStore.getState().setLicenceLocked(null);
        await Promise.resolve();
      });
      expect(get).toHaveBeenCalledTimes(calls + 1);
      expect(result.current.orders.map((o) => o.orderId)).toEqual(['B']);
    }
  );

  it.each([
    ['without a code', { response: { status: 402, data: {} } }, 'blocked'],
    ['with an unknown code', refused('module_not_enabled'), 'blocked'],
  ])('a 402 %s brings back no saved snapshot', async (_, err, lock) => {
    useAuthStore.setState({ user: { tenantId: 't1' } as never });
    get.mockResolvedValueOnce(feed('A'));
    const first = renderHook(() => useExpoSync('loc-1'));
    await act(async () => Promise.resolve());
    first.unmount();

    get.mockRejectedValue(err);
    const { result } = renderHook(() => useExpoSync('loc-1'));
    await act(async () => Promise.resolve());
    expect(useKDSStore.getState().licenceLocked).toBe(lock);
    expect(result.current.orders).toEqual([]);
    expect(result.current.cachedAt).toBeNull();
  });

  it('a real expiry keeps the orders on screen', async () => {
    get.mockResolvedValueOnce(feed('A'));
    const { result } = renderHook(() => useExpoSync('loc-1'));
    await act(async () => Promise.resolve());
    get.mockRejectedValue(refused());
    await tick();
    expect(useKDSStore.getState().licenceLocked).toBe('expired');
    expect(result.current.orders.map((o) => o.orderId)).toEqual(['A']);
  });

  it('a successful poll under the lock asks for a status re-read, without lifting the lock', async () => {
    useKDSStore.setState({ licenceLocked: 'expired', licenceRecheckSeq: 0 });
    get.mockResolvedValue(feed('A'));
    renderHook(() => useExpoSync('loc-1'));
    await act(async () => Promise.resolve());
    expect(useKDSStore.getState().licenceRecheckSeq).toBe(1);
    expect(useKDSStore.getState().licenceLocked).toBe('expired');
  });
});

describe('useExpoSync outage vs other failures', () => {
  beforeEach(() => {
    localStorage.clear();
    useKDSStore.setState({ licenceLocked: null });
    useAuthStore.setState({ user: null });
  });
  const http = (status: number, data: unknown = {}) => ({ response: { status, data } });

  it.each([
    ['network error (no response)', new Error('Network Error'), true],
    ['proxy 503 without a code', http(503, 'Service Unavailable'), true],
    ['proxy 502', http(502), true],
    ['500', http(500), false],
    ['codeless 401', http(401), false],
    ['TERMINAL_PENDING 503', http(503, { error: { code: 'TERMINAL_PENDING' } }), false],
  ])('%s: outage=%s', async (_n, err, outage) => {
    get.mockRejectedValue(err);
    const { result } = renderHook(() => useExpoSync('loc-1'));
    await act(async () => Promise.resolve());
    expect(result.current.error).not.toBeNull();
    expect(result.current.outage).toBe(outage);
  });

  it('a 500 is not worded as a lost connection', async () => {
    get.mockRejectedValue(http(500));
    const { result } = renderHook(() => useExpoSync('loc-1'));
    await act(async () => Promise.resolve());
    expect(result.current.error).not.toMatch(/Nema veze/);
  });

  it('a lock after an outage clears the error and the outage (the lock then explains the screen)', async () => {
    get.mockRejectedValueOnce(new Error('Network Error'));
    const { result } = renderHook(() => useExpoSync('loc-1'));
    await act(async () => Promise.resolve());
    expect(result.current.outage).toBe(true);
    get.mockRejectedValue({
      response: { status: 402, data: { statusCode: 402, code: 'subscription_expired' } },
    });
    await tick();
    expect(result.current.refused).toBe(true);
    expect(result.current.error).toBeNull();
    expect(result.current.outage).toBe(false);
  });

  it('a real failure after a refusal is no longer reported as refused', async () => {
    get.mockRejectedValueOnce({
      response: { status: 402, data: { statusCode: 402, code: 'subscription_expired' } },
    });
    const { result } = renderHook(() => useExpoSync('loc-1'));
    await act(async () => Promise.resolve());
    expect(result.current.refused).toBe(true);
    get.mockRejectedValue(new Error('Network Error'));
    await act(async () => {
      vi.advanceTimersByTime(LICENCE_LOCK_POLL_INTERVAL_MS);
      await Promise.resolve();
    });
    expect(result.current.error).not.toBeNull();
    expect(result.current.refused).toBe(false);
    expect(result.current.outage).toBe(true);
  });
});
