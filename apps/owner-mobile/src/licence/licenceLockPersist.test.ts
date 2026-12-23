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
  describe('the status answer is authoritative and eases a full lock for good', () => {
    const status = (data: unknown) => ({ config: { url: '/licence/status', method: 'get' }, data });
    it.each([
      ['licence_blocked', 'EXPIRED'],
      ['no_entitlement', 'EXPIRED'],
    ] as const)(
      '%s then status %s with reason expired is read-only, also after a restart',
      async (from, state) => {
        const { handleResponseSuccess } = await import('../api/client');
        setLicenceLock(from);
        await flushLicenceLock();
        handleResponseSuccess(status({ state, reason: 'expired' }));
        expect(getLicenceLock()).toBe('subscription_expired');
        await flushLicenceLock();
        await coldStart();
        expect(getLicenceLock()).toBeNull();
      }
    );
    it('NONE after a full licence_blocked lock becomes no_entitlement (also full), restart keeps it', async () => {
      const { handleResponseSuccess } = await import('../api/client');
      setLicenceLock('licence_blocked');
      handleResponseSuccess(status({ state: 'NONE' }));
      await flushLicenceLock();
      await coldStart();
      expect(getLicenceLock()).toBe('no_entitlement');
    });
    it('a 402 body still never eases a full lock', async () => {
      const { handleResponseError } = await import('../api/client');
      setLicenceLock('licence_blocked');
      handleResponseError(
        {
          isAxiosError: true,
          response: { status: 402, data: { code: 'subscription_expired', reason: 'expired' } },
        },
        vi.fn()
      );
      expect(getLicenceLock()).toBe('licence_blocked');
    });
  });
  it('sign-out forgets the lock on disk too, so the next tenant starts clean', async () => {
    raiseLicenceLock('licence_blocked');
    await flushLicenceLock();
    await clearSessionData();
    await coldStart();
    expect(getLicenceLock()).toBeNull();
  });
  it('hydrate does not overwrite a lock the server already set this session', async () => {
    setLicenceLock('subscription_expired');
    await flushLicenceLock();
    // The slow disk still holds the old full lock when hydrate finally reads it.
    await disk.write('licenceLock.v1', JSON.stringify({ version: 1, code: 'licence_blocked' }));
    await hydrateLicenceLock();
    expect(getLicenceLock()).toBe('subscription_expired');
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
