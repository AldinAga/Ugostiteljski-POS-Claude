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
});
