import { beforeEach, describe, expect, it, vi } from 'vitest';

const get = vi.fn();
vi.mock('../api/client', () => ({
  apiClient: { get: (...args: unknown[]) => get(...args) },
}));

import { cogsMarginApi, type CogsMarginReport } from '../api/cogsMarginApi';
import { cogsResourceKey } from './cogsMargin';
import { CommitGate, runResource } from './resourceRun';
import { snapshotKey } from './snapshotScope';
import { __setSnapshotStorage, clearSnapshots } from './snapshotCache';
import { MemoryDurableStore } from './durableStore';

const REPORT = {
  groupBy: 'product',
  currency: 'BAM',
  from: '2026-12-01',
  to: '2026-12-07',
  rows: [],
  coverage: { items: 0, revenueMinor: '12500', byStatus: {} },
  coverageWarning: null,
  refunded: { items: 0, revenueMinor: '0' },
} as CogsMarginReport;

const ownerA = { tenantId: 't1', id: 'u1' };
const ownerB = { tenantId: 't2', id: 'u1' };
const params = {
  locationId: 'loc1',
  from: '2026-12-01',
  to: '2026-12-07',
  groupBy: 'product' as const,
};
const keyFor = (user: { tenantId: string; id: string }) =>
  snapshotKey(user, cogsResourceKey('product', 'loc1', params.from, params.to)) as string;

async function run(user: { tenantId: string; id: string }) {
  const state = {
    data: null as CogsMarginReport | null,
    offline: false,
    error: null as string | null,
    at: null as number | null,
  };
  await runResource<CogsMarginReport>({
    key: keyFor(user),
    load: () => cogsMarginApi.report(params),
    errorMessage: 'Nije moguće učitati maržu.',
    mode: 'initial',
    gate: Object.assign(new CommitGate(), {}),
    sink: {
      setData: (v) => (state.data = v),
      setLastUpdatedAt: (v) => (state.at = v),
      setError: (v) => (state.error = v),
      setOffline: (v) => (state.offline = v),
      setLoading: () => {},
      setRefreshing: () => {},
    },
  });
  return state;
}

const networkError = () => Object.assign(new Error('Network Error'), { isAxiosError: true });

beforeEach(() => {
  get.mockReset();
  __setSnapshotStorage(new MemoryDurableStore());
  clearSnapshots();
});

describe('margin offline cache', () => {
  it('shows the last good report, flagged offline, when the network is gone', async () => {
    get.mockResolvedValueOnce(REPORT);
    const online = await run(ownerA);
    expect(online.offline).toBe(false);

    get.mockRejectedValueOnce(networkError());
    const off = await run(ownerA);
    expect(off.data).toEqual(REPORT);
    expect(off.offline).toBe(true);
    expect(off.at).not.toBeNull();
    expect(off.error).toBeNull();
  });

  it('never shows another tenant the cached report', async () => {
    get.mockResolvedValueOnce(REPORT);
    await run(ownerA);

    get.mockRejectedValueOnce(networkError());
    const other = await run(ownerB);
    expect(other.data).toBeNull();
    expect(other.error).toMatch(/Nema internet/);
  });
});
