import { beforeEach, describe, expect, it, vi } from 'vitest';
import { act, renderHook, waitFor } from '@testing-library/react';
import { useLicenceStatus } from './useLicenceStatus';
import { useKDSStore } from '@/stores/kdsStore';
import { boardApi, licenceApi } from '@/api/endpoints';
import type { BoardOrder } from '@/types/kds';

vi.mock('@/api/endpoints', () => ({
  licenceApi: { status: vi.fn() },
  boardApi: { get: vi.fn(), bump: vi.fn(), recall: vi.fn() },
}));
const status = licenceApi.status as ReturnType<typeof vi.fn>;
const bump = boardApi.bump as ReturnType<typeof vi.fn>;
const recall = boardApi.recall as ReturnType<typeof vi.fn>;

const order = {
  orderId: 'o1',
  type: 'normal',
  elapsedSeconds: 0,
  readyItems: [],
  items: [{ id: 'i1', status: 'preparing', elapsedSeconds: 0 }],
} as unknown as BoardOrder;

// LICENCE-MATRIX: a trial arrives at the screen as VALID or GRACE (the cloud has no separate
// state for it), and both must leave the kitchen fully working with no lock and no notice.
describe.each(['VALID', 'GRACE'])('KDS under a %s licence', (state) => {
  beforeEach(() => {
    vi.clearAllMocks();
    status.mockResolvedValue({ state, reason: null });
    bump.mockResolvedValue({});
    recall.mockResolvedValue({});
    useKDSStore.setState({
      stationId: 's1',
      locationId: 'l1',
      orders: [structuredClone(order)],
      licenceLocked: null,
      licenceLockFromGateway: false,
      recallFailedNotice: null,
      recallNeedsCloudAt: null,
      bumpingIds: [],
      pendingBumps: {},
      queuedBumps: {},
      error: null,
    });
  });

  it('the status read leaves the screen unlocked', async () => {
    renderHook(() => useLicenceStatus(Date.now()));
    await waitFor(() => expect(status).toHaveBeenCalled());
    await act(async () => Promise.resolve());
    expect(useKDSStore.getState().licenceLocked).toBeNull();
  });

  it('bump and recall go through: item moves, no lock, no failure notice', async () => {
    renderHook(() => useLicenceStatus(Date.now()));
    await act(async () => Promise.resolve());
    await act(async () => {
      await useKDSStore.getState().bumpItem('o1', 'i1', 'ready');
    });
    await act(async () => {
      await useKDSStore.getState().recallItem('o1', 'i1');
    });
    const s = useKDSStore.getState();
    expect(s.orders[0]!.items[0]!.status).toBe('ready');
    expect(s.licenceLocked).toBeNull();
    expect(s.recallFailedNotice).toBeNull();
    expect(s.bumpingIds).toEqual([]);
    expect(bump).toHaveBeenCalledTimes(1);
    expect(recall).toHaveBeenCalledTimes(1);
  });
});
