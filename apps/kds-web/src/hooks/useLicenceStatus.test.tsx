import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { renderHook } from '@testing-library/react';
import { useLicenceStatus } from './useLicenceStatus';
import { licenceApi } from '@/api/endpoints';
import { LICENCE_STATUS_POLL_INTERVAL_MS } from '@/utils/licenceLock';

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
