import { describe, it, expect, beforeEach, vi } from 'vitest';
import {
  __setSnapshotStorage,
  clearSnapshots,
  flushSnapshots,
  hydrateSnapshots,
  isSnapshotCacheDurable,
  isSnapshotCacheHydrated,
  readSnapshot,
  snapshotCount,
  writeSnapshot,
} from './snapshotCache';
import type { DurableStore } from './durableStore';

// Keš ističe posle MAX_SNAPSHOT_AGE_MS; fiksni sat drži ovde zadate male timestamp-ove svežim.
beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(1000);
});

/**
 * The store behind Phase 6 §39 — "show the last cached snapshot when offline,
 * clearly labelled". The screens rely on per-key isolation (a report for
 * location A must never be served for location B) and on the fetchedAt stamp
 * being the value the freshness bar renders.
 *
 * As of this revision it is also DURABLE: the second describe() block below
 * simulates an app restart (fresh module state, same underlying storage) and
 * asserts the snapshot is still there — which is what makes the offline
 * indicator meaningful on a cold start.
 */

/**
 * Stand-in for the on-device file store. `durable: true` and a Map that
 * OUTLIVES __setSnapshotStorage() is exactly the "same disk, new process"
 * shape a cold start has.
 */
class FakeDisk implements DurableStore {
  readonly name = 'fake-disk';
  readonly durable = true;
  readonly files = new Map<string, string>();
  writeCount = 0;

  async read(key: string) {
    return this.files.get(key) ?? null;
  }
  async write(key: string, value: string) {
    this.writeCount += 1;
    this.files.set(key, value);
    return true;
  }
  async remove(key: string) {
    this.files.delete(key);
    return true;
  }
}

/** A device where persistence is unavailable — must still work, in memory. */
class DeadDisk implements DurableStore {
  readonly name = 'dead-disk';
  readonly durable = false;
  async read() {
    return null;
  }
  async write() {
    return false;
  }
  async remove() {
    return false;
  }
}

let disk: FakeDisk;

beforeEach(async () => {
  disk = new FakeDisk();
  __setSnapshotStorage(disk);
  await hydrateSnapshots();
});

describe('snapshotCache', () => {
  it('returns null for a key that was never written', () => {
    expect(readSnapshot('missing')).toBeNull();
  });

  it('round-trips data with its fetch timestamp', () => {
    vi.setSystemTime(1_700_000_000_000); // a timestamp in the future would now count as expired
    writeSnapshot('alerts', [{ id: 1 }], 1_700_000_000_000);
    expect(readSnapshot<Array<{ id: number }>>('alerts')).toEqual({
      data: [{ id: 1 }],
      fetchedAt: 1_700_000_000_000,
    });
  });

  it('keeps different query keys isolated from each other', () => {
    writeSnapshot('report:locA', 'a');
    writeSnapshot('report:locB', 'b');
    expect(readSnapshot<string>('report:locA')?.data).toBe('a');
    expect(readSnapshot<string>('report:locB')?.data).toBe('b');
    expect(snapshotCount()).toBe(2);
  });

  it('overwrites an existing key with the newer snapshot', () => {
    writeSnapshot('k', 'old', 1);
    writeSnapshot('k', 'new', 2);
    expect(readSnapshot<string>('k')).toEqual({ data: 'new', fetchedAt: 2 });
    expect(snapshotCount()).toBe(1);
  });

  it('defaults fetchedAt to now when not supplied', () => {
    const before = Date.now();
    writeSnapshot('k', 'v');
    const snapshot = readSnapshot<string>('k');
    expect(snapshot!.fetchedAt).toBeGreaterThanOrEqual(before);
  });

  it('clears everything on demand', () => {
    writeSnapshot('a', 1);
    writeSnapshot('b', 2);
    clearSnapshots();
    expect(snapshotCount()).toBe(0);
    expect(readSnapshot('a')).toBeNull();
  });

  it('reads are synchronous — a write is visible on the very next line', () => {
    // Load-bearing: useResource picks its initial state from readSnapshot()
    // during render, so persistence must never make reads async.
    writeSnapshot('k', 'v', 5);
    expect(readSnapshot<string>('k')).toEqual({ data: 'v', fetchedAt: 5 });
  });
});

describe('snapshotCache durability', () => {
  it('SURVIVES A COLD START: a snapshot written before restart is readable after it', async () => {
    vi.setSystemTime(1_700_000_000_000);
    writeSnapshot('analytics:daily:loc-1', [{ revenueMinor: 12_345 }], 1_700_000_000_000);
    await flushSnapshots();

    // --- simulate an app restart: fresh module state, SAME storage ---------
    __setSnapshotStorage(disk);
    expect(snapshotCount()).toBe(0);
    expect(isSnapshotCacheHydrated()).toBe(false);
    expect(readSnapshot('analytics:daily:loc-1')).toBeNull();

    const result = await hydrateSnapshots();

    expect(result).toEqual({ restored: 1, durable: true });
    expect(isSnapshotCacheHydrated()).toBe(true);
    expect(readSnapshot<Array<{ revenueMinor: number }>>('analytics:daily:loc-1')).toEqual({
      data: [{ revenueMinor: 12_345 }],
      fetchedAt: 1_700_000_000_000,
    });
  });

  it('restores every key independently across a restart', async () => {
    writeSnapshot('a', 1, 10);
    writeSnapshot('b', 2, 20);
    writeSnapshot('c', 3, 30);
    await flushSnapshots();

    __setSnapshotStorage(disk);
    await hydrateSnapshots();

    expect(snapshotCount()).toBe(3);
    expect(readSnapshot<number>('b')).toEqual({ data: 2, fetchedAt: 20 });
  });

  it('does not resurrect snapshots that were cleared before the restart', async () => {
    writeSnapshot('a', 1);
    await flushSnapshots();
    clearSnapshots();
    await flushSnapshots();

    __setSnapshotStorage(disk);
    const result = await hydrateSnapshots();

    expect(result.restored).toBe(0);
    expect(readSnapshot('a')).toBeNull();
  });

  it('never lets an in-session snapshot be clobbered by an older persisted one', async () => {
    // Hydration can only ever race a write if the splash gate is bypassed;
    // when it does, the newer in-memory value must win.
    writeSnapshot('k', 'old', 1);
    await flushSnapshots();

    __setSnapshotStorage(disk);
    writeSnapshot('k', 'fresh', 99);
    await hydrateSnapshots();

    expect(readSnapshot<string>('k')).toEqual({ data: 'fresh', fetchedAt: 99 });
  });

  it('coalesces a burst of writes into a single persisted blob', async () => {
    writeSnapshot('a', 1);
    writeSnapshot('b', 2);
    writeSnapshot('c', 3);
    await flushSnapshots();

    expect(disk.writeCount).toBe(1);
    __setSnapshotStorage(disk);
    expect((await hydrateSnapshots()).restored).toBe(3);
  });

  it('starts empty (and does not throw) when the persisted blob is corrupt', async () => {
    disk.files.set('snapshots.v1', 'not json at all');
    __setSnapshotStorage(disk);

    const result = await hydrateSnapshots();

    expect(result.restored).toBe(0);
    expect(snapshotCount()).toBe(0);
  });

  it('ignores a persisted blob written by a different cache version', async () => {
    disk.files.set(
      'snapshots.v1',
      JSON.stringify({ version: 99, entries: [['a', { data: 1, fetchedAt: 1 }]] })
    );
    __setSnapshotStorage(disk);

    expect((await hydrateSnapshots()).restored).toBe(0);
  });

  it('drops malformed entries but keeps the good ones', async () => {
    disk.files.set(
      'snapshots.v1',
      JSON.stringify({
        version: 1,
        entries: [['good', { data: 1, fetchedAt: 5 }], ['bad', { data: 2 }], 'nope', [42, {}]],
      })
    );
    __setSnapshotStorage(disk);

    expect((await hydrateSnapshots()).restored).toBe(1);
    expect(readSnapshot<number>('good')).toEqual({ data: 1, fetchedAt: 5 });
    expect(readSnapshot('bad')).toBeNull();
  });

  it('hydrateSnapshots is idempotent', async () => {
    writeSnapshot('a', 1);
    await flushSnapshots();
    __setSnapshotStorage(disk);

    expect((await hydrateSnapshots()).restored).toBe(1);
    expect((await hydrateSnapshots()).restored).toBe(0);
    expect(snapshotCount()).toBe(1);
  });

  it('still works in memory — and says durable=false — when persistence is unavailable', async () => {
    __setSnapshotStorage(new DeadDisk());
    await hydrateSnapshots();

    writeSnapshot('k', 'v', 1);
    await flushSnapshots();

    // In-session behaviour is unchanged...
    expect(readSnapshot<string>('k')).toEqual({ data: 'v', fetchedAt: 1 });
    // ...but the app must not claim a cold start will find anything.
    expect(isSnapshotCacheDurable()).toBe(false);
  });

  it('reports durable=true when the device has a real store', () => {
    expect(isSnapshotCacheDurable()).toBe(true);
  });
});
