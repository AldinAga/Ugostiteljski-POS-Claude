import { beforeEach, describe, expect, it, vi } from 'vitest';
import { CommitGate, runResource, type ResourceSink } from './resourceRun';
import { __setSnapshotStorage, readSnapshot, writeSnapshot } from './snapshotCache';
import { MemoryDurableStore } from './durableStore';
import { describeFreshness } from './freshness';
import { setLicenceLock } from '../licence/licenceLock';

// Keš ističe posle MAX_SNAPSHOT_AGE_MS; fiksni sat drži ovde zadate male timestamp-ove svežim.
beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(1000);
});

const locked = {
  isAxiosError: true,
  response: {
    status: 402,
    data: {
      statusCode: 402,
      message: 'Licenca je istekla ili suspendovana.',
      code: 'subscription_expired',
      reason: 'expired',
    },
  },
};

const suspended = {
  isAxiosError: true,
  response: {
    status: 402,
    data: { statusCode: 402, message: 'x', code: 'subscription_expired', reason: 'suspended' },
  },
};

function run(load: () => Promise<unknown>, initial?: { data: unknown; at: number }) {
  const notEntitled = vi.fn();
  const s = {
    data: initial?.data as unknown,
    error: undefined as string | null | undefined,
    offline: undefined as boolean | undefined,
    at: (initial?.at ?? undefined) as number | null | undefined,
    notEntitled,
  };
  const sink: ResourceSink<unknown> = {
    setNotEntitled: notEntitled,
    setData: (v) => (s.data = v),
    setLastUpdatedAt: (v) => (s.at = v),
    setError: (v) => (s.error = v),
    setOffline: (v) => (s.offline = v),
    setLoading: vi.fn(),
    setRefreshing: vi.fn(),
  };
  const gate = new CommitGate();
  return runResource({ key: 'k', load, errorMessage: 'generic', mode: 'initial', gate, sink }).then(
    () => s
  );
}

beforeEach(() => {
  __setSnapshotStorage(new MemoryDurableStore());
  setLicenceLock(null);
});

describe('runResource under a full licence lock', () => {
  it('a suspended licence clears what is on screen and hides the cached report', async () => {
    writeSnapshot('k', { total: 1234 }, 1000);
    // The cached report is already visible when the 402 arrives.
    const s = await run(() => Promise.reject(suspended), { data: { total: 1234 }, at: 1000 });
    expect(s.data).toBeNull();
    expect(s.at).toBeNull();
    expect(s.error).toBe('Pristup je zaključan.');
    expect(readSnapshot('k')?.data).toEqual({ total: 1234 });
  });
  it.each([
    [
      'a network error',
      { isAxiosError: true, code: 'ERR_NETWORK', message: 'Network Error', request: {} },
    ],
    ['a 503', { isAxiosError: true, response: { status: 503, data: { message: 'down' } } }],
    ['a 500', { isAxiosError: true, response: { status: 500, data: {} } }],
  ])(
    'after a full lock was recorded, %s does not bring the cached report back',
    async (_n, err) => {
      writeSnapshot('k', { total: 1234 }, 1000);
      setLicenceLock('licence_blocked');
      const s = await run(() => Promise.reject(err), { data: { total: 1234 }, at: 1000 });
      expect(s.data).toBeNull();
      expect(s.at).toBeNull();
      expect(s.error).toBe('Pristup je zaključan.');
    }
  );
  it('a read-only lock still shows the cache on a network error', async () => {
    writeSnapshot('k', { total: 1 }, 1000);
    setLicenceLock('subscription_expired');
    const s = await run(() =>
      Promise.reject({ isAxiosError: true, code: 'ERR_NETWORK', request: {} })
    );
    expect(s.data).toEqual({ total: 1 });
  });
});

describe('runResource under a licence lock (402)', () => {
  it('keeps the cached report on screen, labelled as cached, and does not treat the lock as a plan limit', async () => {
    writeSnapshot('k', { total: 1234 }, 1000);
    const s = await run(() => Promise.reject(locked));
    expect(s.data).toEqual({ total: 1234 });
    expect(s.at).toBe(1000);
    expect(s.offline).toBe(true);
    expect(s.error).toBeNull();
    expect(readSnapshot('k')?.data).toEqual({ total: 1234 });
    // A lock is not a plan limit: that branch drops the data, this one must never be taken.
    expect(s.notEntitled).not.toHaveBeenCalledWith(true);
  });
  it('without a cache shows the licence reason, not the generic or empty state', async () => {
    const s = await run(() => Promise.reject(locked));
    expect(s.data).toBeUndefined();
    // The banner rendered beside the error already carries the licence title; repeating it doubled it.
    expect(s.error).toBe('Nema sačuvanih podataka za ovaj prikaz.');
    expect(s.error).not.toContain('Licenca');
    expect(s.error).not.toBe('generic');
  });
});

describe('what the bar shows after a real 402 (runResource -> state -> describeFreshness)', () => {
  it('without a cache names the licence lock even though the server answered (offline=false)', async () => {
    const s = await run(() => Promise.reject(locked));
    expect(s.offline).toBe(false);
    const f = describeFreshness({
      lastUpdatedAt: s.at ?? null,
      now: 5000,
      offline: s.offline!,
      licenceLocked: true,
    });
    expect(f.label).toBe('LICENCA ZAKLJUČANA');
  });
  it('with a cache shows the cached time (the snapshot makes it offline=true)', async () => {
    writeSnapshot('k', { total: 1 }, 1000);
    const s = await run(() => Promise.reject(locked));
    const f = describeFreshness({
      lastUpdatedAt: s.at ?? null,
      now: 5000,
      offline: s.offline!,
      licenceLocked: true,
    });
    expect(f.label).toMatch(/^Podaci od /);
  });
});
