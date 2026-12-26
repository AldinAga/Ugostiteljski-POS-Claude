import { beforeEach, describe, expect, it, vi } from 'vitest';

// Same slot-per-call hook harness as useResourceLock.test.ts, here for the cache-on-mount rules.
const h = vi.hoisted(() => {
  const box = {
    states: [] as unknown[],
    refs: [] as { current: unknown }[],
    memos: [] as { deps: unknown[]; v: unknown }[],
    effects: [] as { deps?: unknown[]; cleanup?: unknown }[],
    pending: [] as (() => void)[],
    si: 0,
    ri: 0,
    mi: 0,
    ei: 0,
  };
  const same = (a?: unknown[], b?: unknown[]) =>
    !!a && !!b && a.length === b.length && a.every((x, i) => Object.is(x, b[i]));
  return {
    box,
    reset: () => {
      box.states = [];
      box.refs = [];
      box.memos = [];
      box.effects = [];
    },
    begin: () => {
      box.si = box.ri = box.mi = box.ei = 0;
      box.pending = [];
    },
    same,
  };
});
vi.mock('react', () => ({
  useState: (init: unknown) => {
    const i = h.box.si++;
    if (!(i in h.box.states))
      h.box.states[i] = typeof init === 'function' ? (init as () => unknown)() : init;
    return [
      h.box.states[i],
      (v: unknown) =>
        (h.box.states[i] =
          typeof v === 'function' ? (v as (p: unknown) => unknown)(h.box.states[i]) : v),
    ];
  },
  useRef: (init: unknown) => ((h.box.refs[h.box.ri] ??= { current: init }), h.box.refs[h.box.ri++]),
  useCallback: (f: unknown, deps: unknown[]) => {
    const i = h.box.mi++;
    const m = h.box.memos[i];
    if (m && h.same(m.deps, deps)) return m.v;
    h.box.memos[i] = { deps, v: f };
    return f;
  },
  useEffect: (fn: () => unknown, deps?: unknown[]) => {
    const i = h.box.ei++;
    const prev = h.box.effects[i];
    if (prev && h.same(prev.deps, deps)) return;
    h.box.pending.push(() => {
      if (typeof prev?.cleanup === 'function') (prev.cleanup as () => void)();
      h.box.effects[i] = { deps, cleanup: fn() };
    });
  },
  useSyncExternalStore: (_s: unknown, get: () => unknown) => get(),
}));
vi.mock('react-native', () => ({
  AppState: { currentState: 'active', addEventListener: vi.fn(() => ({ remove: () => {} })) },
}));
vi.mock('../stores/AuthContext', () => ({
  useAuth: () => ({ user: { tenantId: 't1', id: 'u1' } }),
}));
vi.mock('../licence/checkLicenceStatus', () => ({ checkLicenceStatus: async () => undefined }));

import { useResource } from './useResource';
import {
  MAX_SNAPSHOT_AGE_MS,
  __setSnapshotStorage,
  clearSnapshots,
  writeSnapshot,
} from '../utils/snapshotCache';
import { MemoryDurableStore } from '../utils/durableStore';
import { setLicenceLock } from '../licence/licenceLock';

const KEY = 't1:u1:k';
// Never resolves: what the first render shows is then purely what came from the cache.
const load = vi.fn(() => new Promise<{ n: number }>(() => {}));
function render() {
  h.begin();
  const r = useResource<{ n: number }>({ key: 'k', load, errorMessage: 'x' });
  h.box.pending.forEach((f) => f());
  return r;
}

beforeEach(() => {
  h.reset();
  load.mockClear();
  setLicenceLock(null);
  __setSnapshotStorage(new MemoryDurableStore());
  clearSnapshots();
});

describe('useResource: keš pri otvaranju ekrana', () => {
  it('svež snimak se odmah prikazuje, sa svojim vremenom i oznakom keša', () => {
    const fetchedAt = Date.now() - 3 * 24 * 60 * 60 * 1000;
    writeSnapshot(KEY, { n: 7 }, fetchedAt);
    const r = render();
    expect(r.data).toEqual({ n: 7 });
    expect(r.lastUpdatedAt).toBe(fetchedAt);
    expect(r.offline).toBe(true);
    expect(r.loading).toBe(false);
    // Isti ishod posle efekta: efekat ne sme da pregazi keš.
    const again = render();
    expect(again.data).toEqual({ n: 7 });
    expect(again.lastUpdatedAt).toBe(fetchedAt);
    expect(again.offline).toBe(true);
  });

  it('snimak stariji od 7 dana se ne prikazuje: ekran učitava kao da keša nema', () => {
    writeSnapshot(KEY, { n: 7 }, Date.now() - MAX_SNAPSHOT_AGE_MS - 60_000);
    const r = render();
    expect(r.data).toBeNull();
    expect(r.lastUpdatedAt).toBeNull();
    expect(r.offline).toBe(false);
    expect(r.loading).toBe(true);
    expect(render().data).toBeNull();
  });

  it('snimak iz budućnosti preko tolerancije se ne prikazuje', () => {
    writeSnapshot(KEY, { n: 7 }, Date.now() + 60 * 60 * 1000);
    const r = render();
    expect(r.data).toBeNull();
    expect(r.lastUpdatedAt).toBeNull();
  });
});
