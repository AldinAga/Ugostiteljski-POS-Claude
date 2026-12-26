import { describe, it, expect, beforeEach, vi } from 'vitest';
import { getLicenceLock, setLicenceLock } from '../licence/licenceLock';
import { clearSessionData } from './sessionReset';
import {
  __setSnapshotStorage,
  flushSnapshots,
  hydrateSnapshots,
  readSnapshot,
  snapshotCount,
  writeSnapshot,
} from './snapshotCache';
import {
  __setPreferenceStorage,
  getPreference,
  hydratePreferences,
  isSessionScopedPreference,
  setPreference,
} from './preferences';
import type { DurableStore } from './durableStore';

// Keš ističe posle MAX_SNAPSHOT_AGE_MS; fiksni sat drži ovde zadate male timestamp-ove svežim.
beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(1_700_000_100_000);
});

/**
 * Shared-tablet privacy: employee A signs out, employee B signs in, and B must
 * see no trace of A — neither in this process nor after the tablet is
 * restarted, because the snapshot cache is durable.
 *
 * Same FakeDisk shape as snapshotCache.test.ts: a Map that OUTLIVES the
 * __set*Storage() calls, so re-pointing the modules at it is exactly the
 * "same disk, new process" of a cold start.
 */
class FakeDisk implements DurableStore {
  readonly name = 'fake-disk';
  readonly durable = true;
  readonly files = new Map<string, string>();

  async read(key: string) {
    return this.files.get(key) ?? null;
  }
  async write(key: string, value: string) {
    this.files.set(key, value);
    return true;
  }
  async remove(key: string) {
    this.files.delete(key);
    return true;
  }
}

let disk: FakeDisk;

/** Everything employee A touched on Alerts and Reports before signing out. */
async function signInAsEmployeeA(): Promise<void> {
  writeSnapshot(
    'notifications:all:all:all',
    [{ id: 'n1', title: 'Kasa A ne radi' }],
    1_700_000_000_000
  );
  writeSnapshot('analytics:daily:loc-1', { revenueMinor: 987_654 }, 1_700_000_001_000);
  setPreference('alerts.location', 'loc-1');
  setPreference('reports.location', 'loc-1');
  setPreference('inventory.warehouse', 'wh-9');
  setPreference('alerts.severity', 'critical');
  setPreference('reports.range', '30d');
}

/** Re-create module state against the SAME disk — a tablet reboot. */
async function coldStart(): Promise<void> {
  __setSnapshotStorage(disk);
  __setPreferenceStorage(disk);
  await Promise.all([hydrateSnapshots(), hydratePreferences()]);
}

beforeEach(async () => {
  disk = new FakeDisk();
  await coldStart();
});

describe('clearSessionData', () => {
  it('leaves no trace of the previous employee in the same process', async () => {
    await signInAsEmployeeA();

    await clearSessionData();

    expect(snapshotCount()).toBe(0);
    expect(readSnapshot('notifications:all:all:all')).toBeNull();
    expect(readSnapshot('analytics:daily:loc-1')).toBeNull();
    expect(getPreference('alerts.location', 'all')).toBe('all');
    expect(getPreference('reports.location', '')).toBe('');
    expect(getPreference('inventory.warehouse', 'all')).toBe('all');
  });

  it('LEAVES NO TRACE AFTER A COLD START either — the persisted blob is gone', async () => {
    await signInAsEmployeeA();
    await clearSessionData();

    await coldStart();

    expect(snapshotCount()).toBe(0);
    expect(readSnapshot('notifications:all:all:all')).toBeNull();
    expect(readSnapshot('analytics:daily:loc-1')).toBeNull();
    expect(getPreference('alerts.location', 'all')).toBe('all');
    expect(getPreference('inventory.warehouse', 'all')).toBe('all');
  });

  it('removes the persisted blob from disk rather than leaving an empty one', async () => {
    await signInAsEmployeeA();
    await flushSnapshots();
    expect(disk.files.has('snapshots.v1')).toBe(true);

    await clearSessionData();

    expect(disk.files.has('snapshots.v1')).toBe(false);
  });

  it('does not need a flush to be awaited by the caller — it awaits its own', async () => {
    writeSnapshot('k', 'v');
    await clearSessionData();
    // A write scheduled BEFORE the clear must not land after it.
    await coldStart();
    expect(readSnapshot('k')).toBeNull();
  });

  it('keeps device-level UI preferences: the tablet stays configured for its counter', async () => {
    await signInAsEmployeeA();
    setPreference('reports.tab', 'by-item');

    await clearSessionData();

    expect(getPreference('alerts.severity', 'all')).toBe('critical');
    expect(getPreference('reports.range', '7d')).toBe('30d');
    expect(getPreference('reports.tab', 'daily')).toBe('by-item');
  });

  it('keeps those UI preferences across a cold start too', async () => {
    await signInAsEmployeeA();
    await clearSessionData();

    await coldStart();

    expect(getPreference('alerts.severity', 'all')).toBe('critical');
    expect(getPreference('reports.range', '7d')).toBe('30d');
  });

  it('clears the licence lock so the next account does not inherit the banner', async () => {
    setLicenceLock('subscription_expired');
    await clearSessionData();
    expect(getLicenceLock()).toBeNull();
  });

  it('is safe to call with nothing cached (first launch, repeated sign-outs)', async () => {
    await clearSessionData();
    await clearSessionData();
    expect(snapshotCount()).toBe(0);
  });

  it('snapshots written by the NEXT employee survive — the wipe is a one-off', async () => {
    await signInAsEmployeeA();
    await clearSessionData();

    writeSnapshot('notifications:all:all:all', [{ id: 'n2', title: 'B alert' }], 1_700_000_100_000);
    await flushSnapshots();

    await coldStart();
    expect(readSnapshot<Array<{ id: string }>>('notifications:all:all:all')?.data).toEqual([
      { id: 'n2', title: 'B alert' },
    ]);
  });
});

describe('isSessionScopedPreference', () => {
  it('treats tenant-scoped entity ids as session data', () => {
    expect(isSessionScopedPreference('alerts.location')).toBe(true);
    expect(isSessionScopedPreference('reports.location')).toBe(true);
    expect(isSessionScopedPreference('inventory.warehouse')).toBe(true);
  });

  it('treats UI shape choices as device preferences', () => {
    expect(isSessionScopedPreference('alerts.severity')).toBe(false);
    expect(isSessionScopedPreference('alerts.status')).toBe(false);
    expect(isSessionScopedPreference('reports.tab')).toBe(false);
    expect(isSessionScopedPreference('reports.range')).toBe(false);
  });

  it('covers a filter added later that follows the naming convention', () => {
    expect(isSessionScopedPreference('dashboard.location')).toBe(true);
  });
});
