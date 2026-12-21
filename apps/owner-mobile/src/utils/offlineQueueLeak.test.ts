import { beforeEach, describe, expect, it } from 'vitest';
import { CommitGate, runResource, type ResourceSink } from './resourceRun';
import { snapshotKey } from './snapshotScope';
import {
  __setSnapshotStorage,
  flushSnapshots,
  hydrateSnapshots,
  readSnapshot,
  snapshotCount,
  writeSnapshot,
} from './snapshotCache';
import { clearSessionData, endSession } from './sessionReset';
import { MemoryDurableStore } from './durableStore';

/**
 * Offline queue (#118) leak coverage: the durable snapshot cache that backs
 * "OFFLINE PODACI" must never serve one location's, tenant's or user's data to
 * another, in memory or after a tablet restart.
 */
const A = { tenantId: 't1', id: 'u1' };
const OTHER_TENANT = { tenantId: 't2', id: 'u1' };
const OTHER_USER = { tenantId: 't1', id: 'u2' };

let disk: MemoryDurableStore;

beforeEach(() => {
  disk = new MemoryDurableStore();
  __setSnapshotStorage(disk);
});

const key = (user: typeof A, k: string) => snapshotKey(user, k)!;

function sinkFor<T>() {
  const s = { data: null as T | null, error: null as string | null, offline: false };
  const sink: ResourceSink<T> = {
    setData: (v) => (s.data = v),
    setLastUpdatedAt: () => {},
    setError: (v) => (s.error = v),
    setOffline: (v) => (s.offline = v),
    setLoading: () => {},
    setRefreshing: () => {},
  };
  return { s, sink };
}

const offlineError = () => Object.assign(new Error('Network Error'), { code: 'ERR_NETWORK' });

/** Mounted screen asks for `k` as `user` while the network is down. */
async function openOffline(user: typeof A, k: string) {
  const { s, sink } = sinkFor<{ v: string }>();
  await runResource({
    key: key(user, k),
    mode: 'initial',
    gate: openGate(),
    load: async () => {
      throw offlineError();
    },
    errorMessage: 'x',
    sink,
  });
  return s;
}

function openGate() {
  const g = new CommitGate();
  g.open();
  return g;
}

describe('offline queue cache key', () => {
  it('contains tenant, user and location', () => {
    const k = key(A, 'owner:live:loc-7');
    expect(k).toContain('t1');
    expect(k).toContain('u1');
    expect(k).toContain('loc-7');
  });

  it('differs when any one of tenant, user or location differs', () => {
    const base = key(A, 'owner:live:loc-1');
    expect(key(OTHER_TENANT, 'owner:live:loc-1')).not.toBe(base);
    expect(key(OTHER_USER, 'owner:live:loc-1')).not.toBe(base);
    expect(key(A, 'owner:live:loc-2')).not.toBe(base);
  });

  it('is null (no read, no write) when nobody is signed in', () => {
    expect(snapshotKey(null, 'k')).toBeNull();
    expect(snapshotKey({ tenantId: '', id: 'u1' }, 'k')).toBeNull();
    expect(snapshotKey({ tenantId: 't1', id: '' }, 'k')).toBeNull();
  });
});

describe('offline read after a context switch', () => {
  it('location A -> B offline does not show A data', async () => {
    writeSnapshot(key(A, 'owner:live:loc-1'), { v: 'A-revenue' });
    const onB = await openOffline(A, 'owner:live:loc-2');
    expect(onB.data).toBeNull();
    expect(onB.error).not.toBeNull();
    const onA = await openOffline(A, 'owner:live:loc-1');
    expect(onA.data).toEqual({ v: 'A-revenue' });
    expect(onA.offline).toBe(true);
  });

  it('same device, different tenant offline does not read the old cache', async () => {
    writeSnapshot(key(A, 'owner:live:loc-1'), { v: 'tenant-1-secret' });
    const s = await openOffline(OTHER_TENANT, 'owner:live:loc-1');
    expect(s.data).toBeNull();
    expect(s.error).not.toBeNull();
  });

  it('same tenant, different user offline does not read the old cache', async () => {
    writeSnapshot(key(A, 'owner:live:loc-1'), { v: 'user-1-secret' });
    const s = await openOffline(OTHER_USER, 'owner:live:loc-1');
    expect(s.data).toBeNull();
  });

  it('a restart does not let another account hydrate the previous one', async () => {
    writeSnapshot(key(A, 'owner:live:loc-1'), { v: 'x' });
    await flushSnapshots();
    __setSnapshotStorage(disk);
    await hydrateSnapshots();
    expect(readSnapshot(key(OTHER_TENANT, 'owner:live:loc-1'))).toBeNull();
    expect(readSnapshot(key(OTHER_USER, 'owner:live:loc-1'))).toBeNull();
    expect(readSnapshot(key(A, 'owner:live:loc-1'))).not.toBeNull();
    expect(await disk.read('snapshots.v1')).not.toBeNull();
  });
});

describe('sign-out and session expiry', () => {
  const PREFIXES = [
    'owner:live:loc-1',
    'owner:top-items:loc-1',
    'notifications:all:all:all',
    'analytics:all:loc-1,loc-2',
    'cash:loc-1',
    'cogs:category:loc-1',
  ];

  it('clearSessionData removes every prefix from memory and from disk', async () => {
    for (const p of PREFIXES) writeSnapshot(key(A, p), { v: p });
    await flushSnapshots();
    expect(snapshotCount()).toBe(PREFIXES.length);
    expect(await disk.read('snapshots.v1')).not.toBeNull();

    await clearSessionData();

    for (const p of PREFIXES) expect(readSnapshot(key(A, p))).toBeNull();
    expect(snapshotCount()).toBe(0);
    expect(await disk.read('snapshots.v1')).toBeNull();
    __setSnapshotStorage(disk);
    expect((await hydrateSnapshots()).restored).toBe(0);
  });

  it('endSession (AuthContext.clearSession) wipes the cache even when the keychain throws', async () => {
    writeSnapshot(key(A, 'cash:loc-1'), { v: 1 });
    await flushSnapshots();
    const removed: string[] = [];
    await endSession(
      async (k) => {
        removed.push(k);
        throw new Error('keychain locked');
      },
      ['tokens', 'user']
    );
    expect(removed).toEqual(['tokens']);
    expect(snapshotCount()).toBe(0);
    expect(await disk.read('snapshots.v1')).toBeNull();
  });

  it('endSession removes every credential key and wipes memory and disk', async () => {
    writeSnapshot(key(A, 'cash:loc-1'), { v: 1 });
    await flushSnapshots();
    const removed: string[] = [];
    await endSession(async (k) => void removed.push(k), ['tokens', 'user']);
    expect(removed).toEqual(['tokens', 'user']);
    expect(readSnapshot(key(A, 'cash:loc-1'))).toBeNull();
    expect(await disk.read('snapshots.v1')).toBeNull();
  });
});

describe('in-flight write that lands after sign-out', () => {
  it('is not readable by the next user and is not left on disk', async () => {
    const { sink } = sinkFor<{ v: string }>();
    let release!: (v: { v: string }) => void;
    const pending = runResource({
      key: key(A, 'owner:live:loc-1'),
      mode: 'initial',
      gate: openGate(), // screen still mounted when sign-out happens
      load: () => new Promise((r) => (release = r)),
      errorMessage: 'x',
      sink,
    });

    await clearSessionData(); // employee A signs out while the request is open
    release({ v: 'A-late-response' });
    await pending;
    await flushSnapshots();

    // Next user on the same tablet.
    expect(readSnapshot(key(OTHER_USER, 'owner:live:loc-1'))).toBeNull();
    expect(readSnapshot(key(OTHER_TENANT, 'owner:live:loc-1'))).toBeNull();
    // And nothing of A's survives, in memory or on disk, after the wipe.
    expect(snapshotCount()).toBe(0);
    expect(await disk.read('snapshots.v1')).toBeNull();
  });
});
