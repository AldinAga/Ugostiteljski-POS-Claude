import { beforeEach, describe, expect, it, vi } from 'vitest';

const get = vi.fn();
vi.mock('../api/client', () => ({
  apiClient: { get: (...args: unknown[]) => get(...args) },
}));

import { licenseApi } from '../api/licenseApi';
import { licenseResourceKey, type LicenseStatus } from './license';
import { CommitGate, runResource } from './resourceRun';
import { snapshotKey } from './snapshotScope';
import { __setSnapshotStorage, clearSnapshots } from './snapshotCache';
import { MemoryDurableStore } from './durableStore';

const SUMMARY: LicenseStatus = {
  state: 'VALID',
  currentPeriodEnd: '2027-06-01T00:00:00Z',
  graceUntil: null,
  modules: ['orders'],
  limits: {},
};
const ownerA = { tenantId: 't1', id: 'u1' };
const ownerB = { tenantId: 't2', id: 'u1' };

async function run(user: { tenantId: string; id: string }) {
  const state = {
    data: null as LicenseStatus | null,
    offline: false,
    error: null as string | null,
  };
  await runResource<LicenseStatus>({
    key: snapshotKey(user, licenseResourceKey()) as string,
    load: () => licenseApi.status(),
    errorMessage: 'Podaci o licenci nisu dostupni.',
    mode: 'initial',
    gate: new CommitGate(),
    sink: {
      setData: (v) => (state.data = v),
      setLastUpdatedAt: () => {},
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

describe('licence offline cache', () => {
  it('calls the session-scoped path without any tenant id', async () => {
    get.mockResolvedValueOnce(SUMMARY);
    await run(ownerA);
    expect(get).toHaveBeenCalledWith('/licence/status');
  });

  it('shows the last good summary, flagged offline, when the network is gone', async () => {
    get.mockResolvedValueOnce(SUMMARY);
    await run(ownerA);
    get.mockRejectedValueOnce(networkError());
    const off = await run(ownerA);
    expect(off.data).toEqual(SUMMARY);
    expect(off.offline).toBe(true);
  });

  it('never shows another tenant the cached summary', async () => {
    get.mockResolvedValueOnce(SUMMARY);
    await run(ownerA);
    get.mockRejectedValueOnce(networkError());
    const other = await run(ownerB);
    expect(other.data).toBeNull();
  });

  it('a failed load with no cache is an error, never invented data', async () => {
    get.mockRejectedValueOnce(new Error('404'));
    const s = await run(ownerA);
    expect(s.data).toBeNull();
    expect(s.error).not.toBeNull();
  });
});

describe('empty answer over an existing cache', () => {
  it.each([null, ''])('a %j body keeps the old summary but flags it as not fresh', async (body) => {
    get.mockResolvedValueOnce(SUMMARY);
    await run(ownerA);
    get.mockResolvedValueOnce(body);
    const s = await run(ownerA);
    expect(s.data).toEqual(SUMMARY);
    expect(s.offline).toBe(true);
  });
});

describe('any failure over a cache is flagged offline', () => {
  it('a 5xx (answered, not a transport error) over the snapshot is still not fresh', async () => {
    get.mockResolvedValueOnce(SUMMARY);
    await run(ownerA);
    get.mockRejectedValueOnce(
      Object.assign(new Error('500'), { isAxiosError: true, response: { status: 500 } })
    );
    const s = await run(ownerA);
    expect(s.data).toEqual(SUMMARY);
    expect(s.offline).toBe(true);
  });
});

describe('empty answers', () => {
  it.each([null, ''])('a %j body is an error and is never cached', async (body) => {
    get.mockResolvedValueOnce(body);
    const s = await run(ownerA);
    expect(s.data).toBeNull();
    expect(s.error).toBe('Podaci o licenci nisu dostupni.');
    get.mockRejectedValueOnce(networkError());
    const later = await run(ownerA);
    expect(later.data).toBeNull();
  });
});
