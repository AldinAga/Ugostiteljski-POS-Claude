import { beforeEach, describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

vi.mock('../api/client', () => ({
  apiClient: { get: vi.fn(async () => []), patch: vi.fn(async () => ({})) },
}));

import { apiClient } from '../api/client';
import { notificationsApi } from '../api/notificationsApi';
import { snapshotKey } from './snapshotScope';
import { clearSnapshots, readSnapshot, writeSnapshot } from './snapshotCache';
import { clearSessionData } from './sessionReset';
import { cogsResourceKey } from './cogsMargin';
import { alertsKey, cashKey, liveKey, reportAllKey, reportKey, topItemsKey } from './resourceKeys';

const A = { tenantId: 't1', id: 'u1' };
const src = (rel: string) => readFileSync(resolve(__dirname, '..', rel), 'utf8');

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

  it('every location-dependent screen key changes with the location input', () => {
    const r = ['2026-01-01', '2026-01-02'] as const;
    const pairs: Array<[string, string]> = [
      [liveKey('loc-1'), liveKey('loc-2')],
      [liveKey('loc-1'), liveKey('all')],
      [topItemsKey('loc-1'), topItemsKey('loc-1,loc-2')],
      [cashKey('loc-1', 'loc-1', ...r), cashKey('loc-2', 'loc-2', ...r)],
      [cashKey('all', 'a,b', ...r), cashKey('all', 'a,b,c', ...r)],
      [reportKey('sales', 'loc-1', ...r), reportKey('sales', 'loc-2', ...r)],
      [reportAllKey('a,b', ...r), reportAllKey('a,b,c', ...r)],
      [alertsKey('open', 'all', 'loc-1'), alertsKey('open', 'all', 'loc-2')],
      [cogsResourceKey('category', 'loc-1', ...r), cogsResourceKey('category', 'loc-2', ...r)],
    ];
    for (const [a, b] of pairs) expect(a).not.toBe(b);
  });

  it('after a location switch the old location snapshot is not served', () => {
    put(A, liveKey('loc-1'), { revenueMinor: 100 });
    expect(get(A, liveKey('loc-1'))).toMatchObject({ data: { revenueMinor: 100 } });
    expect(get(A, liveKey('loc-2'))).toBeNull();
    put(A, alertsKey('open', 'all', 'loc-1'), [{ id: 'n1' }]);
    expect(get(A, alertsKey('open', 'all', 'loc-2'))).toBeNull();
  });

  it('screens build their keys through resourceKeys (no inline template)', () => {
    // Guards the wiring only; the key behaviour is proven above.
    expect(src('screens/DashboardScreen.tsx')).toContain('liveKey(scope)');
    expect(src('screens/CashSessionsScreen.tsx')).toContain('cashKey(');
    expect(src('screens/ReportsScreen.tsx')).toContain('reportAllKey(');
    expect(src('screens/AlertsScreen.tsx')).toContain('alertsKey(');
  });

  it('sign-out / account change wipes every snapshot', async () => {
    put(A, 'owner:dashboard', { x: 1 });
    await clearSessionData();
    expect(get(A, 'owner:dashboard')).toBeNull();
  });

  it('useResource keys every read/write through snapshotKey(user, ...)', () => {
    const s = src('hooks/useResource.ts');
    expect(s).toContain('snapshotKey(user, callerKey)');
    expect(s).toContain("enabled = callerEnabled && key !== ''");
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
