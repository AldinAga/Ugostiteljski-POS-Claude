import { beforeEach, describe, expect, it, vi } from 'vitest';

// Small hook harness: state, refs, memo and effects persist between renders (slot per call
// position), unlike the stubs in useResourceScope.test.ts that build fresh state every call.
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
const addListener = vi.hoisted(() => vi.fn(() => ({ remove: () => {} })));
vi.mock('react-native', () => ({
  AppState: { currentState: 'active', addEventListener: addListener },
}));
vi.mock('../stores/AuthContext', () => ({
  useAuth: () => ({ user: { tenantId: 't1', id: 'u1' } }),
}));
const check = vi.hoisted(() => vi.fn(async () => undefined));
vi.mock('../licence/checkLicenceStatus', () => ({ checkLicenceStatus: check }));

import { useResource } from './useResource';
import { __setSnapshotStorage, clearSnapshots } from '../utils/snapshotCache';
import { MemoryDurableStore } from '../utils/durableStore';
import { setLicenceLock } from '../licence/licenceLock';

const load = vi.fn(async () => ({ n: 1 }));
function render(extra: { enabled?: boolean; refreshIntervalMs?: number } = {}) {
  h.begin();
  const r = useResource<{ n: number }>({ key: 'k', load, errorMessage: 'x', ...extra });
  h.box.pending.forEach((f) => f());
  return r;
}
const settle = () => new Promise((r) => setTimeout(r, 0));
const LOADING = 2; // state slot order in useResource: data, lastUpdatedAt, loading

beforeEach(() => {
  h.reset();
  load.mockClear();
  check.mockClear();
  addListener.mockClear();
  setLicenceLock(null);
  __setSnapshotStorage(new MemoryDurableStore());
  clearSnapshots();
});

describe('useResource under a full licence lock', () => {
  it('loads and shows data when unlocked (harness sanity)', async () => {
    render();
    await settle();
    expect(render().data).toEqual({ n: 1 });
    expect(load).toHaveBeenCalledTimes(1);
  });

  it('hides data, error and time once the lock is raised, and the effect does not start loading', async () => {
    render();
    await settle();
    expect(render().data).toEqual({ n: 1 });
    load.mockClear();
    setLicenceLock('licence_blocked');
    const r = render();
    expect(r.data).toBeNull();
    expect(r.lastUpdatedAt).toBeNull();
    expect(r.loading).toBe(false);
    expect(r.error).toBe('Pristup je zaključan.');
    expect(h.box.states[LOADING]).toBe(false); // effect bailed out, did not set loading
    await settle();
    expect(load).not.toHaveBeenCalled();
  });

  it('run does not send the resource request under the lock; retry and pull ask the licence instead', async () => {
    const r0 = render();
    await settle();
    setLicenceLock('licence_blocked');
    load.mockClear();
    const r = render();
    await r.refresh();
    await r.reload();
    expect(load).not.toHaveBeenCalled();
    expect(check).toHaveBeenCalledTimes(2);
    void r0;
  });

  it('the first render under a lock reports loading false, not the initial true', () => {
    setLicenceLock('licence_blocked');
    expect(render().loading).toBe(false);
  });

  it('silent background ticks and returning to the app stay quiet under the lock', async () => {
    render({ refreshIntervalMs: 1000 });
    await settle();
    setLicenceLock('licence_blocked');
    load.mockClear();
    check.mockClear();
    const onChange = (addListener.mock.calls as unknown as [string, (s: string) => void][])[0][1];
    onChange('active');
    await settle();
    expect(check).not.toHaveBeenCalled();
    expect(load).not.toHaveBeenCalled();
  });

  it('lifting the lock reloads the resource', async () => {
    setLicenceLock('licence_blocked');
    render();
    await settle();
    expect(load).not.toHaveBeenCalled();
    setLicenceLock(null);
    render();
    await settle();
    expect(load).toHaveBeenCalledTimes(1);
    expect(render().data).toEqual({ n: 1 });
  });

  it('a disabled resource sends nothing on refresh, reload or retry, locked or not', async () => {
    const r = render({ enabled: false });
    await r.refresh();
    await r.reload();
    setLicenceLock('licence_blocked');
    await render({ enabled: false }).refresh();
    expect(load).not.toHaveBeenCalled();
    expect(check).not.toHaveBeenCalled();
  });

  it('polling subscribes to AppState only when enabled and an interval is set', () => {
    render({ enabled: false, refreshIntervalMs: 1000 });
    render({ refreshIntervalMs: 0 });
    expect(addListener).not.toHaveBeenCalled();
    h.reset();
    render({ refreshIntervalMs: 1000 });
    expect(addListener).toHaveBeenCalledTimes(1);
  });
});
