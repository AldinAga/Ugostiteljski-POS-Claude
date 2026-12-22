import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, renderHook } from '@testing-library/react';
import { useLicenceStatus } from './useLicenceStatus';
import { licenceApi } from '@/api/endpoints';
import { useKDSStore } from '@/stores/kdsStore';
import {
  LICENCE_RECHECK_MIN_INTERVAL_MS,
  LICENCE_STATUS_POLL_INTERVAL_MS,
} from '@/utils/licenceLock';

vi.mock('@/api/endpoints', () => ({ licenceApi: { status: vi.fn() } }));
const status = licenceApi.status as ReturnType<typeof vi.fn>;

describe('useLicenceStatus pacing', () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date', 'performance', 'setTimeout'] });
    status.mockReset().mockResolvedValue({ state: 'VALID' });
  });
  afterEach(() => vi.useRealTimers());

  it('re-reads after 5 minutes even when the wall clock was set back', () => {
    const T = 1_800_000_000_000;
    const { rerender } = renderHook(({ now }) => useLicenceStatus(now), {
      initialProps: { now: T },
    });
    expect(status).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(LICENCE_STATUS_POLL_INTERVAL_MS - 1000);
    rerender({ now: T - 3_600_000 });
    expect(status).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(2000);
    rerender({ now: T - 3_598_000 });
    expect(status).toHaveBeenCalledTimes(2);
  });
});

describe('useLicenceStatus stale answers', () => {
  const T = 1_800_000_000_000;
  const deferred = () => {
    let resolve!: (v: unknown) => void;
    const promise = new Promise((r) => (resolve = r));
    return { promise, resolve };
  };

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date', 'performance', 'setTimeout'] });
    status.mockReset();
    useKDSStore.setState({ licenceLocked: null, licenceRecheckSeq: 0, licenceLockSeq: 0 });
  });
  afterEach(() => vi.useRealTimers());

  it('a VALID read sent before a licence_blocked 402 does not lift the block', async () => {
    const early = deferred();
    status.mockReturnValueOnce(early.promise);
    renderHook(() => useLicenceStatus(T));
    expect(status).toHaveBeenCalledTimes(1);

    // The 402 arrives while the read is in flight (its own re-read is throttled away).
    act(() => useKDSStore.getState().lockLicence('blocked'));
    await act(async () => early.resolve({ state: 'VALID' }));
    expect(useKDSStore.getState().licenceLocked).toBe('blocked');
  });

  it('of two overlapping reads, the older answer landing last changes nothing', async () => {
    useKDSStore.setState({ licenceLocked: 'blocked' });
    const older = deferred();
    const newer = deferred();
    status.mockReturnValueOnce(older.promise).mockReturnValueOnce(newer.promise);
    renderHook(() => useLicenceStatus(T));
    // A success under the lock asks for a re-read once the throttle has passed: no new lock.
    vi.advanceTimersByTime(LICENCE_RECHECK_MIN_INTERVAL_MS + 1000);
    act(() => useKDSStore.getState().recheckLicenceIfLocked());
    expect(status).toHaveBeenCalledTimes(2);

    await act(async () => newer.resolve({ state: 'EXPIRED' }));
    await act(async () => older.resolve({ state: 'VALID' }));
    expect(useKDSStore.getState().licenceLocked).toBe('blocked');

    // Control: the latest read saying VALID does lift it.
    status.mockResolvedValueOnce({ state: 'VALID' });
    vi.advanceTimersByTime(LICENCE_RECHECK_MIN_INTERVAL_MS + 1000);
    await act(async () => useKDSStore.getState().recheckLicenceIfLocked());
    expect(useKDSStore.getState().licenceLocked).toBeNull();
  });

  it.each([
    [true, 'blocked'],
    [false, null],
  ])(
    'the site gateway lock (423: %s) is not lifted by a VALID cloud status, a cloud lock is',
    async (fromGateway, after) => {
      status.mockResolvedValue({ state: 'VALID', reason: null });
      act(() => useKDSStore.getState().lockLicence('blocked', fromGateway));
      renderHook(() => useLicenceStatus(T));
      await act(async () => {});
      expect(status).toHaveBeenCalled();
      expect(useKDSStore.getState().licenceLocked).toBe(after);
    }
  );
});

describe('useLicenceStatus reads state AND reason (#341: suspended is EXPIRED too)', () => {
  const T = 1_800_000_000_000;

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date', 'performance', 'setTimeout'] });
    status.mockReset();
    useKDSStore.setState({ licenceLocked: null, licenceRecheckSeq: 0, licenceLockSeq: 0 });
  });
  afterEach(() => vi.useRealTimers());

  it.each([
    [{ state: 'EXPIRED', reason: 'expired' }, null, 'expired'],
    // A cloud older than #341 sends no reason: its EXPIRED is a real expiry.
    [{ state: 'EXPIRED' }, null, 'expired'],
    [{ state: 'EXPIRED', reason: 'suspended' }, null, 'blocked'],
    [{ state: 'EXPIRED', reason: 'revoked' }, null, 'blocked'],
    [{ state: 'EXPIRED', reason: 'cancelled' }, null, 'blocked'],
    [{ state: 'EXPIRED', reason: 'unknown' }, null, 'blocked'],
    [{ state: 'EXPIRED', reason: 'frozen' }, null, 'blocked'],
    [{ state: 'NONE', reason: null }, null, 'none'],
    [{ state: 'VALID', reason: null }, 'blocked', null],
    [{ state: 'GRACE', reason: null }, 'expired', null],
    // A status that names the reason is authoritative both ways.
    [{ state: 'EXPIRED', reason: 'suspended' }, 'expired', 'blocked'],
    [{ state: 'EXPIRED', reason: 'expired' }, 'blocked', 'expired'],
    // Without a reason it cannot tell a block from an expiry: a 402 block stays.
    [{ state: 'EXPIRED' }, 'blocked', 'blocked'],
    // reason: null under EXPIRED is not in the contract (only an older cloud omits the key): a block.
    [{ state: 'EXPIRED', reason: null }, null, 'blocked'],
    [{ state: 'EXPIRED', reason: null }, 'expired', 'blocked'],
    // A current cloud's NONE (reason null) is authoritative over a 402 block.
    [{ state: 'NONE', reason: null }, 'blocked', 'none'],
    // Not a licence answer at all: nothing changes.
    [{ state: 'SOMETHING', reason: 'expired' }, 'expired', 'expired'],
  ])('%j over lock %s gives %s', async (body, before, after) => {
    useKDSStore.setState({ licenceLocked: before as never });
    status.mockResolvedValue(body);
    renderHook(() => useLicenceStatus(T));
    await act(async () => Promise.resolve());
    expect(useKDSStore.getState().licenceLocked).toBe(after);
  });
});

describe('useLicenceStatus under a 402 loop', () => {
  const T = 1_800_000_000_000;

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date', 'performance', 'setTimeout'] });
    status.mockReset();
    useKDSStore.setState({ licenceLocked: null, licenceRecheckSeq: 0, licenceLockSeq: 0 });
  });
  afterEach(() => vi.useRealTimers());

  it.each([
    ['rejects', () => status.mockRejectedValue(new Error('Network Error'))],
    ['answers', () => status.mockResolvedValue({ state: 'EXPIRED', reason: 'suspended' })],
  ])(
    'a 402 every 3 s reads the status at most once per 60 s, also when the read %s',
    async (_, arrange) => {
      arrange();
      const { rerender } = renderHook(({ now }) => useLicenceStatus(now), {
        initialProps: { now: T },
      });
      expect(status).toHaveBeenCalledTimes(1); // the mount read
      for (let t = 3000; t < LICENCE_RECHECK_MIN_INTERVAL_MS; t += 3000) {
        vi.advanceTimersByTime(3000);
        await act(async () => useKDSStore.getState().lockLicence('blocked'));
        rerender({ now: T + t });
      }
      expect(status).toHaveBeenCalledTimes(1);

      // Control: past the 60 s the next 402 does ask once more, and only once.
      vi.advanceTimersByTime(3000);
      await act(async () => useKDSStore.getState().lockLicence('blocked'));
      await act(async () => useKDSStore.getState().lockLicence('blocked'));
      expect(status).toHaveBeenCalledTimes(2);
    }
  );
});
