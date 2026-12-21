import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../api/client', () => ({
  apiClient: { get: vi.fn(async () => []), patch: vi.fn(async () => ({})) },
}));

import { apiClient } from '../api/client';
import { notificationsApi } from '../api/notificationsApi';
import { snapshotKey } from './snapshotScope';
import { clearSnapshots, readSnapshot, writeSnapshot } from './snapshotCache';
import { clearSessionData } from './sessionReset';
import { cogsResourceKey } from './cogsMargin';

const A = { tenantId: 't1', id: 'u1' };

beforeEach(() => clearSnapshots());

describe('offline cache never crosses tenant, user or location', () => {
  const put = (user: typeof A, key: string, v: unknown) =>
    writeSnapshot(snapshotKey(user, key)!, v);
  const get = (user: typeof A, key: string) => readSnapshot(snapshotKey(user, key)!);

  it('another tenant or another user (same ids elsewhere) reads nothing', () => {
    put(A, 'owner:live:loc-1', { revenueMinor: 100 });
    expect(get(A, 'owner:live:loc-1')).not.toBeNull();
    expect(get({ tenantId: 't2', id: 'u1' }, 'owner:live:loc-1')).toBeNull();
    expect(get({ tenantId: 't1', id: 'u2' }, 'owner:live:loc-1')).toBeNull();
  });

  it('cogs resource key differs per location', () => {
    expect(cogsResourceKey('category', 'loc-1', '2026-01-01', '2026-01-02')).not.toBe(
      cogsResourceKey('category', 'loc-2', '2026-01-01', '2026-01-02')
    );
  });

  it('sign-out / account change wipes every snapshot', async () => {
    put(A, 'owner:dashboard', { x: 1 });
    await clearSessionData();
    expect(get(A, 'owner:dashboard')).toBeNull();
  });
});

describe('rule prefs are tenant-scoped by the session, never by the client', () => {
  it('list and update hit tenant-less URLs with no tenant or location in params/body', async () => {
    await notificationsApi.listRules();
    await notificationsApi.updateRule('r1', { enabled: true });
    expect(apiClient.get).toHaveBeenCalledWith('/notification-rules');
    expect(apiClient.patch).toHaveBeenCalledWith('/notification-rules/r1', { enabled: true });
  });
});
