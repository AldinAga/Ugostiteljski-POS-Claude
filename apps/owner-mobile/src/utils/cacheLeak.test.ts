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

  it('location-dependent screen keys differ per location and for "all"', () => {
    const live = (scope: string) =>
      src('screens/DashboardScreen.tsx').includes('`owner:live:${scope}`') && scope;
    expect(live('loc-1')).toBe('loc-1');
    expect(cogsResourceKey('category', 'loc-1', '2026-01-01', '2026-01-02')).not.toBe(
      cogsResourceKey('category', 'loc-2', '2026-01-01', '2026-01-02')
    );
    // Each location-dependent useResource key must interpolate its location input.
    expect(src('screens/DashboardScreen.tsx')).toContain('`owner:top-items:${topKey}`');
    expect(src('screens/CashSessionsScreen.tsx')).toContain('${scope}:${locationIdsInScope.join(');
    expect(src('screens/ReportsScreen.tsx')).toContain('${effectiveLocationId}');
    expect(src('screens/ReportsScreen.tsx')).toContain('analytics:all:${locationIdsKey}');
    expect(src('screens/AlertsScreen.tsx')).toContain('${locationFilter}');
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
