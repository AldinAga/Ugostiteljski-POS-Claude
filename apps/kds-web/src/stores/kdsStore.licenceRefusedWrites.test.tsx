import { beforeEach, describe, expect, it, vi } from 'vitest';
import { useKDSStore } from '@/stores/kdsStore';
import { useAuthStore } from '@/stores/authStore';
import { boardApi } from '@/api/endpoints';
import type { BoardOrder } from '@/types/kds';

vi.mock('@/api/endpoints', () => ({
  boardApi: { get: vi.fn(), bump: vi.fn(), recall: vi.fn() },
}));

const bump = boardApi.bump as ReturnType<typeof vi.fn>;
const recall = boardApi.recall as ReturnType<typeof vi.fn>;

const cloud = (status: number, code: string, reason?: string) => ({
  response: { status, data: { statusCode: status, code, ...(reason ? { reason } : {}) } },
});

// One row per licence state a kitchen can be in when the server refuses a write. `keeps` is the
// contract: a real expiry still shows the board, every other state empties it.
const STATES = [
  { name: 'expired (402)', err: cloud(402, 'subscription_expired'), lock: 'expired', keeps: true },
  {
    name: 'suspended (402 + reason)',
    err: cloud(402, 'subscription_expired', 'suspended'),
    lock: 'blocked',
    keeps: false,
  },
  { name: 'no licence (402)', err: cloud(402, 'no_entitlement'), lock: 'none', keeps: false },
  {
    name: 'gateway lock (423 KDS_LICENCE_LOCKED)',
    err: cloud(423, 'KDS_LICENCE_LOCKED'),
    lock: 'blocked',
    keeps: false,
  },
  {
    name: 'gateway plain expiry (423)',
    err: {
      response: { status: 423, data: { statusCode: 423, reasonCode: 'ENTITLEMENT_EXPIRED' } },
    },
    lock: 'expired',
    keeps: true,
  },
] as const;

const order = {
  orderId: 'o1',
  type: 'normal',
  elapsedSeconds: 0,
  readyItems: [{ id: 'r1', status: 'ready', elapsedSeconds: 0 }],
  items: [{ id: 'i1', status: 'preparing', elapsedSeconds: 0 }],
} as unknown as BoardOrder;

describe.each(STATES)('server refuses a write: $name', ({ err, lock, keeps }) => {
  beforeEach(() => {
    vi.clearAllMocks();
    localStorage.clear();
    useAuthStore.setState({ user: null });
    useKDSStore.setState({
      stationMounts: 1,
      stationId: 's1',
      locationId: 'l1',
      orders: [structuredClone(order)],
      lastUpdatedAt: 1,
      isConnected: true,
      licenceLocked: null,
      readFailed: false,
      cachedAt: null,
      bumpingIds: [],
      pendingBumps: {},
      queuedBumps: {},
      recallFailedNotice: null,
      recallNeedsCloudAt: null,
      error: null,
    });
  });

  it('bump: no success shown, item back where it was, nothing queued, lock named', async () => {
    bump.mockRejectedValue(err);
    await useKDSStore.getState().bumpItem('o1', 'i1', 'ready');
    const s = useKDSStore.getState();
    expect(s.licenceLocked).toBe(lock);
    expect(s.bumpingIds).toEqual([]);
    expect(s.pendingBumps).toEqual({});
    expect(s.queuedBumps).toEqual({});
    if (keeps) expect(s.orders[0]!.items[0]!.status).toBe('preparing');
    else expect(s.orders).toEqual([]);
  });

  it('recall: item stays ready, no "undone" state, lock named, button free again', async () => {
    recall.mockRejectedValue(err);
    await useKDSStore.getState().recallItem('o1', 'r1');
    const s = useKDSStore.getState();
    expect(s.licenceLocked).toBe(lock);
    expect(s.bumpingIds).toEqual([]);
    // A lock has its own screen: no generic failure notice and no "waits for the cloud" notice.
    expect(s.recallFailedNotice).toBeNull();
    expect(s.recallNeedsCloudAt).toBeNull();
    if (keeps) {
      expect(s.orders[0]!.readyItems.map((i) => i.id)).toEqual(['r1']);
      expect(s.orders[0]!.items.map((i) => i.id)).toEqual(['i1']);
    } else expect(s.orders).toEqual([]);
  });
});
