import { beforeEach, describe, expect, it, vi } from 'vitest';

// No React renderer in this harness: run the hook with stubbed React primitives so the real
// useResource key code (the part that scopes the cache) executes.
vi.mock('react', () => ({
  useState: (v: unknown) => [typeof v === 'function' ? (v as () => unknown)() : v, () => {}],
  useRef: (v: unknown) => ({ current: v }),
  useEffect: () => {},
  useCallback: (f: unknown) => f,
}));
vi.mock('react-native', () => ({ AppState: { addEventListener: () => ({ remove: () => {} }) } }));
let currentUser: { tenantId: string; id: string } | null = null;
vi.mock('../stores/AuthContext', () => ({ useAuth: () => ({ user: currentUser }) }));

import { useResource } from './useResource';
import { licenseResourceKey, type LicenseStatus } from '../utils/license';
import { __setSnapshotStorage, clearSnapshots, writeSnapshot } from '../utils/snapshotCache';
import { MemoryDurableStore } from '../utils/durableStore';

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
