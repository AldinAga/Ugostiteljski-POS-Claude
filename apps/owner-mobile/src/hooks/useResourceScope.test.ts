import { beforeEach, describe, expect, it, vi } from 'vitest';

const subs = vi.hoisted(() => [] as Array<(l: () => void) => () => void>);
// Values the next useState calls return in call order (data, lastUpdatedAt), as if state already held them.
const held = vi.hoisted(() => ({ vals: [] as unknown[], i: 0 }));
// No React renderer in this harness: run the hook with stubbed React primitives so the real
// useResource key code (the part that scopes the cache) executes.
vi.mock('react', () => ({
  useState: (v: unknown) => {
    const i = held.i++;
    if (i < held.vals.length) return [held.vals[i], () => {}];
    return [typeof v === 'function' ? (v as () => unknown)() : v, () => {}];
  },
  useRef: (v: unknown) => ({ current: v }),
  useEffect: () => {},
  useCallback: (f: unknown) => f,
  useSyncExternalStore: (sub: (l: () => void) => () => void, get: () => unknown) => {
    subs.push(sub);
    return get();
  },
}));
vi.mock('react-native', () => ({ AppState: { addEventListener: () => ({ remove: () => {} }) } }));
let currentUser: { tenantId: string; id: string } | null = null;
vi.mock('../stores/AuthContext', () => ({ useAuth: () => ({ user: currentUser }) }));

vi.mock('../licence/checkLicenceStatus', () => ({ checkLicenceStatus: async () => undefined }));

import { useResource } from './useResource';
import { licenseResourceKey, type LicenseStatus } from '../utils/license';
import { __setSnapshotStorage, clearSnapshots, writeSnapshot } from '../utils/snapshotCache';
import { MemoryDurableStore } from '../utils/durableStore';
import { raiseLicenceLock, setLicenceLock } from '../licence/licenceLock';

// Keš ističe posle MAX_SNAPSHOT_AGE_MS; fiksni sat drži ovde zadate male timestamp-ove svežim.
beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(1000);
});

const status: LicenseStatus = {
  state: 'VALID',
  currentPeriodEnd: null,
  graceUntil: null,
  modules: ['orders'],
  limits: {},
};
const useLicense = () =>
  useResource<LicenseStatus>({
    key: licenseResourceKey(),
    load: async () => status,
    errorMessage: 'x',
  });

beforeEach(() => {
  __setSnapshotStorage(new MemoryDurableStore());
  clearSnapshots();
  writeSnapshot('t1:u1:license', status, 1000); // tenant 1, user 1 cached it
});

describe('licence cache through the real useResource key path', () => {
  it('the owner who cached it gets it back', () => {
    currentUser = { tenantId: 't1', id: 'u1' };
    expect(useLicense().data).toEqual(status);
  });
  it('another tenant or another user never sees it', () => {
    currentUser = { tenantId: 't2', id: 'u1' };
    expect(useLicense().data).toBeNull();
    currentUser = { tenantId: 't1', id: 'u2' };
    expect(useLicense().data).toBeNull();
  });
});

describe('full licence lock reaches screens without polling', () => {
  beforeEach(() => setLicenceLock(null));
  it('a cached snapshot is not shown under a full lock (initial state)', () => {
    currentUser = { tenantId: 't1', id: 'u1' };
    raiseLicenceLock('licence_blocked');
    const r = useLicense();
    expect(r.data).toBeNull();
    expect(r.lastUpdatedAt).toBeNull();
    expect(r.error).toBe('Pristup je zaključan.');
  });
  it('raising a full lock on a screen that has data drops the data at once', () => {
    currentUser = { tenantId: 't1', id: 'u1' };
    expect(useLicense().data).toEqual(status);
    raiseLicenceLock('no_entitlement');
    const r = useLicense();
    expect(r.data).toBeNull();
    expect(r.error).toBe('Pristup je zaključan.');
  });
  it('state that already holds data is hidden under a full lock', () => {
    currentUser = { tenantId: 't1', id: 'u1' };
    raiseLicenceLock('licence_blocked');
    held.vals = [status, 1000];
    held.i = 0;
    const r = useLicense();
    held.vals = [];
    expect(r.data).toBeNull();
    expect(r.lastUpdatedAt).toBeNull();
  });
  it('a read-only lock (expired) keeps the data', () => {
    currentUser = { tenantId: 't1', id: 'u1' };
    raiseLicenceLock('subscription_expired');
    expect(useLicense().data).toEqual(status);
  });
  it('subscribes to the lock store, so open screens re-render on a new lock', () => {
    currentUser = { tenantId: 't1', id: 'u1' };
    subs.length = 0;
    useLicense();
    const listener = vi.fn();
    const off = subs[0](listener);
    raiseLicenceLock('licence_blocked');
    expect(listener).toHaveBeenCalled();
    off();
  });
});
