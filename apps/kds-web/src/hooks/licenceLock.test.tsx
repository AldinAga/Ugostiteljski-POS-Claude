import { describe, it, expect, vi, beforeEach } from 'vitest';
import { renderHook, waitFor } from '@testing-library/react';
import { useBoardSync } from './useBoardSync';
import { useKDSStore } from '@/stores/kdsStore';
import { boardApi } from '@/api/endpoints';
import { isLicenceLockedError, LICENCE_LOCK_POLL_INTERVAL_MS } from '@/utils/licenceLock';
import type { BoardOrder } from '@/types/kds';

vi.mock('@/api/endpoints', () => ({
  boardApi: { get: vi.fn(), bump: vi.fn() },
}));
vi.mock('@/hooks/useWebSocket', () => ({ useWebSocket: () => ({ send: vi.fn() }) }));
const useIntervalMock = vi.fn();
vi.mock('@/hooks/useInterval', () => ({
  useInterval: (cb: () => void, delay: number | null) => useIntervalMock(cb, delay),
}));

/** Exactly what apps/cloud-api LicenceGuard throws (licence.guard.ts). */
const expired = (code = 'subscription_expired') => ({
  response: {
    status: 402,
    data: { statusCode: 402, message: 'Licenca je istekla ili suspendovana.', code },
  },
});

const received = {
  orderId: 'o1',
  items: [],
  readyItems: [],
  elapsedSeconds: 0,
} as unknown as BoardOrder;

describe('licence lock contract (cloud-api LicenceGuard)', () => {
  it('matches 402 + both guard codes, and nothing else', () => {
    expect(isLicenceLockedError(expired('subscription_expired'))).toBe(true);
    expect(isLicenceLockedError(expired('no_entitlement'))).toBe(true);
    expect(isLicenceLockedError(expired('something_else'))).toBe(false);
    expect(
      isLicenceLockedError({ response: { status: 403, data: { code: 'no_entitlement' } } })
    ).toBe(false);
    expect(isLicenceLockedError({ response: { status: 402, data: {} } })).toBe(false);
    expect(isLicenceLockedError(new Error('402'))).toBe(false);
  });
});

describe('KDS under an expired licence', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    useKDSStore.setState({
      stationId: 's1',
      locationId: 'l1',
      orders: [received],
      lastUpdatedAt: 1,
      isConnected: true,
      licenceLocked: false,
      error: null,
    } as Partial<ReturnType<typeof useKDSStore.getState>>);
  });

  it('keeps received orders, shows no retry error and slows polling', async () => {
    (boardApi.get as ReturnType<typeof vi.fn>).mockRejectedValue(expired());
    renderHook(() => useBoardSync());
    await waitFor(() => expect(useKDSStore.getState().licenceLocked).toBe(true));
    expect(useKDSStore.getState().orders).toEqual([received]);
    expect(useKDSStore.getState().error).toBeNull();
    expect(useIntervalMock).toHaveBeenLastCalledWith(
      expect.any(Function),
      LICENCE_LOCK_POLL_INTERVAL_MS
    );
  });

  it('a plain outage is not mistaken for a licence lock', async () => {
    (boardApi.get as ReturnType<typeof vi.fn>).mockRejectedValue(new Error('Network Error'));
    renderHook(() => useBoardSync());
    await waitFor(() => expect(useKDSStore.getState().error).not.toBeNull());
    expect(useKDSStore.getState().licenceLocked).toBe(false);
  });

  it('a refused bump marks the lock and rolls the item back', async () => {
    const order = {
      orderId: 'o1',
      type: 'normal',
      elapsedSeconds: 0,
      readyItems: [],
      items: [{ id: 'i1', status: 'preparing', elapsedSeconds: 0 }],
    } as unknown as BoardOrder;
    useKDSStore.setState({ orders: [order] });
    (boardApi.bump as ReturnType<typeof vi.fn>).mockRejectedValue(expired());
    await useKDSStore.getState().bumpItem('o1', 'i1', 'ready');
    expect(useKDSStore.getState().licenceLocked).toBe(true);
    expect(useKDSStore.getState().orders[0]!.items[0]!.status).toBe('preparing');
  });

  it('a successful board answer lifts the lock (licence renewed)', () => {
    useKDSStore.setState({ licenceLocked: true });
    useKDSStore
      .getState()
      .setBoard({ station: { id: 's1', code: 'K', name: 'K' }, orders: [] } as never);
    expect(useKDSStore.getState().licenceLocked).toBe(false);
  });
});
