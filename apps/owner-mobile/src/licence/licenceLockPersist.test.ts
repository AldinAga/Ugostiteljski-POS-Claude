import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  __setLicenceLockStorage,
  flushLicenceLock,
  getLicenceLock,
  hydrateLicenceLock,
  raiseLicenceLock,
  setLicenceLock,
} from './licenceLock';
import { MemoryDurableStore } from '../utils/durableStore';
import { __setSnapshotStorage, readSnapshot, writeSnapshot } from '../utils/snapshotCache';
import { clearSessionData } from '../utils/sessionReset';

// Keš ističe posle MAX_SNAPSHOT_AGE_MS; fiksni sat drži timestamp 1000 svežim.
beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(1000);
});

vi.mock('expo-secure-store', () => ({ getItemAsync: vi.fn() }));
vi.mock('react-native', () => ({ Platform: { OS: 'ios' } }));
vi.mock('expo-constants', () => ({ default: { expoConfig: { extra: {} } } }));

let disk: MemoryDurableStore;
beforeEach(() => {
  disk = new MemoryDurableStore();
  __setLicenceLockStorage(disk);
  __setSnapshotStorage(new MemoryDurableStore());
});

/** Simulates a process restart: memory lost, disk kept. */
async function coldStart() {
  __setLicenceLockStorage(disk);
  await hydrateLicenceLock();
}

describe('a full licence lock survives a cold start', () => {
  it('is restored from disk before any screen reads data, and hides the cached report', async () => {
    writeSnapshot('t:u:k', { total: 99 }, 1000);
    expect(readSnapshot('t:u:k')?.data).toEqual({ total: 99 });
    setLicenceLock('licence_blocked');
    await flushLicenceLock();
    await coldStart();
    expect(getLicenceLock()).toBe('licence_blocked');
    expect(readSnapshot('t:u:k')).toBeNull();
  });
  it('no_entitlement (cancelled, state NONE) is persisted and restored hiding the cache', async () => {
    writeSnapshot('t:u:k', { total: 99 }, 1000);
    setLicenceLock('no_entitlement');
    await flushLicenceLock();
    await coldStart();
    expect(getLicenceLock()).toBe('no_entitlement');
    expect(readSnapshot('t:u:k')).toBeNull();
  });
  it('a read-only lock is not persisted', async () => {
    setLicenceLock('subscription_expired');
    await flushLicenceLock();
    await coldStart();
    expect(getLicenceLock()).toBeNull();
  });
  it('the cache comes back when the server confirms VALID/GRACE (lock lifted) and stays gone after a restart', async () => {
    writeSnapshot('t:u:k', { total: 99 }, 1000);
    setLicenceLock('licence_blocked');
    await flushLicenceLock();
    expect(readSnapshot('t:u:k')).toBeNull();
    setLicenceLock(null);
    await flushLicenceLock();
    expect(readSnapshot('t:u:k')?.data).toEqual({ total: 99 });
    await coldStart();
    expect(getLicenceLock()).toBeNull();
  });
  it('sign-out forgets the lock on disk too, so the next tenant starts clean', async () => {
    raiseLicenceLock('licence_blocked');
    await flushLicenceLock();
    await clearSessionData();
    await coldStart();
    expect(getLicenceLock()).toBeNull();
  });
  it('a damaged blob is ignored', async () => {
    await disk.write('licenceLock.v1', '{not json');
    await coldStart();
    expect(getLicenceLock()).toBeNull();
    await disk.write(
      'licenceLock.v1',
      JSON.stringify({ version: 1, code: 'subscription_expired' })
    );
    await coldStart();
    expect(getLicenceLock()).toBeNull();
  });
});
