import { describe, it, expect, beforeEach, vi } from 'vitest';
import { CommitGate, runResource, type ResourceSink } from './resourceRun';
import { __setSnapshotStorage, readSnapshot, snapshotCount, writeSnapshot } from './snapshotCache';
import { MemoryDurableStore } from './durableStore';

// Keš ističe posle MAX_SNAPSHOT_AGE_MS; fiksni sat drži ovde zadate male timestamp-ove svežim.
beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(1000);
});

/**
 * The screen state useResource owns, recorded so a test can assert what the
 * user would actually be looking at after a race.
 */
function createSink<T>() {
  const state = {
    data: null as T | null,
    lastUpdatedAt: null as number | null,
    error: null as string | null,
    offline: false,
    loading: true,
    refreshing: false,
    writes: 0,
  };
  const sink: ResourceSink<T> = {
    setData: (v) => {
      state.data = v;
      state.writes += 1;
    },
    setLastUpdatedAt: (v) => {
      state.lastUpdatedAt = v;
      state.writes += 1;
    },
    setError: (v) => {
      state.error = v;
      state.writes += 1;
    },
    setOffline: (v) => {
      state.offline = v;
      state.writes += 1;
    },
    setLoading: (v) => {
      state.loading = v;
      state.writes += 1;
    },
    setRefreshing: (v) => {
      state.refreshing = v;
      state.writes += 1;
    },
  };
  return { state, sink };
}

/** A loader the test resolves by hand, so resolution ORDER is the variable. */
function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

beforeEach(() => {
  __setSnapshotStorage(new MemoryDurableStore());
});

describe('CommitGate', () => {
  it('only the newest ticket may commit', () => {
    const gate = new CommitGate();
    const a = gate.begin();
    const b = gate.begin();
    expect(gate.canCommit(a)).toBe(false);
    expect(gate.canCommit(b)).toBe(true);
  });

  it('a closed gate refuses even the newest ticket', () => {
    const gate = new CommitGate();
    const t = gate.begin();
    gate.close();
    expect(gate.canCommit(t)).toBe(false);
    expect(gate.isOpen).toBe(false);
  });

  it('reopens on remount (React 18 StrictMode mounts effects twice)', () => {
    const gate = new CommitGate();
    gate.close();
    gate.open();
    const t = gate.begin();
    expect(gate.canCommit(t)).toBe(true);
  });
});

describe('runResource — out-of-order resolution', () => {
  it('AlertsScreen: "Sve" resolving AFTER "Kritično" does not overwrite the screen', async () => {
    const gate = new CommitGate();
    const { state, sink } = createSink<string[]>();

    const all = deferred<string[]>();
    const critical = deferred<string[]>();

    // Tap "Sve" — request A starts.
    const runA = runResource({
      key: 'notifications:all:all:all',
      load: () => all.promise,
      errorMessage: 'greska',
      mode: 'initial',
      gate,
      sink,
    });
    // Tap "Kritično" immediately — request B starts and supersedes A.
    const runB = runResource({
      key: 'notifications:all:critical:all',
      load: () => critical.promise,
      errorMessage: 'greska',
      mode: 'initial',
      gate,
      sink,
      now: () => 2_000,
    });

    // B (the filter the chip shows) lands first...
    critical.resolve(['critical-1']);
    await runB;
    expect(state.data).toEqual(['critical-1']);

    // ...and the slow A lands last. Before the fix this clobbered the screen
    // with every severity while the chip still read "Kritično".
    all.resolve(['critical-1', 'info-1', 'warning-1']);
    await runA;

    expect(state.data).toEqual(['critical-1']);
    expect(state.lastUpdatedAt).toBe(2_000);
    expect(state.loading).toBe(false);
  });

  it('ReportsScreen: a superseded date range does not restore its own spinner state', async () => {
    const gate = new CommitGate();
    const { state, sink } = createSink<number>();

    const slow = deferred<number>();
    const fast = deferred<number>();

    const runA = runResource({
      key: 'analytics:daily:loc-1:7d',
      load: () => slow.promise,
      errorMessage: 'greska',
      mode: 'initial',
      gate,
      sink,
    });
    const runB = runResource({
      key: 'analytics:daily:loc-1:30d',
      load: () => fast.promise,
      errorMessage: 'greska',
      mode: 'refresh',
      gate,
      sink,
    });

    expect(state.refreshing).toBe(true);
    slow.resolve(7);
    await runA;
    // A is superseded: it must not clear B's refresh spinner.
    expect(state.refreshing).toBe(true);
    expect(state.data).toBeNull();

    fast.resolve(30);
    await runB;
    expect(state.data).toBe(30);
    expect(state.refreshing).toBe(false);
    expect(state.loading).toBe(false);
  });

  it('a superseded FAILURE cannot paint an error over the newer result', async () => {
    const gate = new CommitGate();
    const { state, sink } = createSink<string>();

    const failing = deferred<string>();
    const ok = deferred<string>();

    const runA = runResource({
      key: 'k:a',
      load: () => failing.promise,
      errorMessage: 'Greska pri ucitavanju.',
      mode: 'initial',
      gate,
      sink,
    });
    const runB = runResource({
      key: 'k:b',
      load: () => ok.promise,
      errorMessage: 'Greska pri ucitavanju.',
      mode: 'initial',
      gate,
      sink,
    });

    ok.resolve('b');
    await runB;
    failing.reject(new Error('boom'));
    await runA;

    expect(state.data).toBe('b');
    expect(state.error).toBeNull();
    expect(state.offline).toBe(false);
  });

  it('still caches the superseded response under ITS OWN key', async () => {
    const gate = new CommitGate();
    const { sink } = createSink<string>();

    const a = deferred<string>();
    const b = deferred<string>();
    const runA = runResource({
      key: 'k:a',
      load: () => a.promise,
      errorMessage: 'e',
      mode: 'initial',
      gate,
      sink,
      now: () => 10,
    });
    const runB = runResource({
      key: 'k:b',
      load: () => b.promise,
      errorMessage: 'e',
      mode: 'initial',
      gate,
      sink,
      now: () => 20,
    });

    b.resolve('B');
    await runB;
    a.resolve('A');
    await runA;

    // Switching the filter back must not refetch from scratch.
    expect(readSnapshot<string>('k:a')).toEqual({ data: 'A', fetchedAt: 10 });
    expect(readSnapshot<string>('k:b')).toEqual({ data: 'B', fetchedAt: 20 });
  });

  it('the last request to START wins, even if it is the same key (reload over a stalled load)', async () => {
    const gate = new CommitGate();
    const { state, sink } = createSink<string>();

    const first = deferred<string>();
    const second = deferred<string>();
    const runA = runResource({
      key: 'k',
      load: () => first.promise,
      errorMessage: 'e',
      mode: 'initial',
      gate,
      sink,
      now: () => 1,
    });
    const runB = runResource({
      key: 'k',
      load: () => second.promise,
      errorMessage: 'e',
      mode: 'refresh',
      gate,
      sink,
      now: () => 2,
    });

    second.resolve('fresh');
    await runB;
    first.resolve('stale');
    await runA;

    expect(state.data).toBe('fresh');
    expect(state.lastUpdatedAt).toBe(2);
  });
});

describe("runResource — 'background' mode (Phase 6 §5 polling fallback)", () => {
  it('updates data/lastUpdatedAt but never toggles the visible refreshing spinner', async () => {
    const gate = new CommitGate();
    const { state, sink } = createSink<string>();

    await runResource({
      key: 'owner:dashboard',
      load: async () => 'fresh',
      errorMessage: 'e',
      mode: 'background',
      gate,
      sink,
      now: () => 999,
    });

    expect(state.data).toBe('fresh');
    expect(state.lastUpdatedAt).toBe(999);
    // The whole point: a periodic silent tick must not flash RefreshControl's
    // native spinner the way an explicit pull-to-refresh does.
    expect(state.refreshing).toBe(false);
  });

  it('still falls back to a cached snapshot and marks offline on a failed tick', async () => {
    writeSnapshot('owner:dashboard', 'cached', 100);
    const gate = new CommitGate();
    const { state, sink } = createSink<string>();

    await runResource({
      key: 'owner:dashboard',
      load: async () => {
        throw new Error('Network Error');
      },
      errorMessage: 'e',
      mode: 'background',
      gate,
      sink,
    });

    expect(state.data).toBe('cached');
    expect(state.offline).toBe(true);
    expect(state.refreshing).toBe(false);
  });

  it("does not clear an in-progress pull-to-refresh's spinner if a background tick lands mid-flight", async () => {
    const gate = new CommitGate();
    const { state, sink } = createSink<string>();

    const pull = deferred<string>();
    const runPull = runResource({
      key: 'k',
      load: () => pull.promise,
      errorMessage: 'e',
      mode: 'refresh',
      gate,
      sink,
    });
    expect(state.refreshing).toBe(true);

    // A background tick starts and finishes WHILE the pull-to-refresh is still
    // in flight — it is a distinct, newer attempt, so it legitimately
    // supersedes the pull per CommitGate's "latest wins" rule. It must still
    // never have touched `refreshing` itself.
    await runResource({
      key: 'k',
      load: async () => 'from-background',
      errorMessage: 'e',
      mode: 'background',
      gate,
      sink,
    });
    expect(state.data).toBe('from-background');

    pull.resolve('from-pull');
    await runPull;
    // The superseded pull must not resurrect its own spinner over the
    // background tick's result.
    expect(state.data).toBe('from-background');
  });
});

describe('runResource — resolution after unmount', () => {
  it('a screen popped mid-flight is never written to, and never warns', async () => {
    const warn = vi.spyOn(console, 'error').mockImplementation(() => {});
    const gate = new CommitGate();
    const { state, sink } = createSink<string>();

    const pending = deferred<string>();
    const run = runResource({
      key: 'k',
      load: () => pending.promise,
      errorMessage: 'e',
      mode: 'initial',
      gate,
      sink,
    });

    gate.close(); // navigation.goBack()
    const writesAtUnmount = state.writes;

    pending.resolve('late');
    await run;

    expect(state.writes).toBe(writesAtUnmount);
    expect(state.data).toBeNull();
    expect(state.loading).toBe(true); // untouched, not reset on a dead screen
    expect(warn).not.toHaveBeenCalled();
    warn.mockRestore();
  });

  it('does not touch storage after unmount', async () => {
    const gate = new CommitGate();
    const { sink } = createSink<string>();

    const pending = deferred<string>();
    const run = runResource({
      key: 'k',
      load: () => pending.promise,
      errorMessage: 'e',
      mode: 'initial',
      gate,
      sink,
    });

    gate.close();
    pending.resolve('late');
    await run;

    expect(snapshotCount()).toBe(0);
    expect(readSnapshot('k')).toBeNull();
  });

  it('a rejection after unmount is swallowed, not rethrown', async () => {
    const gate = new CommitGate();
    const { state, sink } = createSink<string>();

    const pending = deferred<string>();
    const run = runResource({
      key: 'k',
      load: () => pending.promise,
      errorMessage: 'e',
      mode: 'initial',
      gate,
      sink,
    });

    gate.close();
    pending.reject(new Error('network died'));

    await expect(run).resolves.toBeUndefined();
    expect(state.error).toBeNull();
    expect(state.offline).toBe(false);
  });
});

describe('runResource — behaviour preserved from before the fix', () => {
  it('commits data, timestamp and cleared error on the happy path', async () => {
    const gate = new CommitGate();
    const { state, sink } = createSink<string>();

    await runResource({
      key: 'k',
      load: async () => 'v',
      errorMessage: 'e',
      mode: 'initial',
      gate,
      sink,
      now: () => 500,
    });

    expect(state).toMatchObject({
      data: 'v',
      lastUpdatedAt: 500,
      error: null,
      offline: false,
      loading: false,
      refreshing: false,
    });
    expect(readSnapshot<string>('k')).toEqual({ data: 'v', fetchedAt: 500 });
  });

  it('§39: falls back to the snapshot, labelled offline, when the network is down', async () => {
    writeSnapshot('k', 'cached', 42);
    const gate = new CommitGate();
    const { state, sink } = createSink<string>();

    await runResource({
      key: 'k',
      load: async () => {
        throw new Error('Network Error');
      },
      errorMessage: 'Greska pri ucitavanju.',
      mode: 'initial',
      gate,
      sink,
    });

    expect(state.data).toBe('cached');
    expect(state.lastUpdatedAt).toBe(42);
    expect(state.offline).toBe(true);
    expect(state.error).toBeNull();
  });

  it('surfaces the Serbian error when a failure has no snapshot to fall back on', async () => {
    const gate = new CommitGate();
    const { state, sink } = createSink<string>();

    await runResource({
      key: 'k',
      load: async () => {
        throw new Error('boom');
      },
      errorMessage: 'Greska pri ucitavanju izvestaja.',
      mode: 'initial',
      gate,
      sink,
    });

    expect(state.error).toBe('Greska pri ucitavanju izvestaja.');
    expect(state.offline).toBe(false);
    expect(state.loading).toBe(false);
  });

  it('offline with no snapshot says so explicitly', async () => {
    const gate = new CommitGate();
    const { state, sink } = createSink<string>();

    await runResource({
      key: 'k',
      load: async () => {
        throw new Error('Network Error');
      },
      errorMessage: 'Greska pri ucitavanju.',
      mode: 'initial',
      gate,
      sink,
    });

    expect(state.error).toBe('Nema internet konekcije i nema sačuvanih podataka.');
  });
});

describe('runResource not-entitled', () => {
  const planError = () => ({
    isAxiosError: true,
    response: {
      status: 403,
      data: { message: "Module 'analytics' is not entitled for this tenant" },
    },
  });

  function recordingSink() {
    const calls: Record<string, unknown[]> = {};
    const rec = (k: string) => (v: unknown) => {
      (calls[k] ??= []).push(v);
    };
    const sink: ResourceSink<unknown> = {
      setData: rec('data'),
      setLastUpdatedAt: rec('at'),
      setError: rec('error'),
      setOffline: rec('offline'),
      setLoading: rec('loading'),
      setRefreshing: rec('refreshing'),
      setNotEntitled: rec('notEntitled'),
    };
    return { calls, sink };
  }

  it('does not serve a cached snapshot or an error for a plan 403', async () => {
    // A snapshot exists, so the ordinary failure path WOULD serve it.
    writeSnapshot('ne:test', { revenue: 1 }, 1000);
    const { calls, sink } = recordingSink();
    await runResource({
      key: 'ne:test',
      mode: 'initial',
      gate: new CommitGate(),
      errorMessage: 'x',
      load: async () => {
        throw planError();
      },
      sink,
    });
    expect(calls.notEntitled).toEqual([true]);
    expect(calls.data).toEqual([null]);
    expect(calls.error).toEqual([null]);
  });

  it('clears the flag again on a later success', async () => {
    const { calls, sink } = recordingSink();
    await runResource({
      key: 'ne:ok',
      mode: 'initial',
      gate: new CommitGate(),
      errorMessage: 'x',
      load: async () => 42,
      sink,
    });
    expect(calls.notEntitled).toEqual([false]);
  });

  it('treats a permission 403 as an ordinary error, not a plan gate', async () => {
    const { calls, sink } = recordingSink();
    await runResource({
      key: 'ne:perm',
      mode: 'initial',
      gate: new CommitGate(),
      errorMessage: 'Greska',
      load: async () => {
        throw {
          isAxiosError: true,
          response: { status: 403, data: { message: 'Missing permission' } },
        };
      },
      sink,
    });
    expect(calls.notEntitled).toBeUndefined();
    expect(calls.error).toEqual(['Greska']);
  });
});

describe('runResource — cached data stays labelled until a real success', () => {
  const serverDown = { response: { status: 503 }, message: 'Service Unavailable' };
  const networkDown = { code: 'ERR_NETWORK', message: 'Network Error' };

  it('cache + network down: shows the cached data, banner on, no error', async () => {
    writeSnapshot('k', ['stari'], 1000);
    const { state, sink } = createSink<string[]>();
    await runResource({
      key: 'k',
      load: () => Promise.reject(networkDown),
      errorMessage: 'greska',
      mode: 'initial',
      gate: openGate(),
      sink,
    });
    expect(state.data).toEqual(['stari']);
    expect(state.lastUpdatedAt).toBe(1000);
    expect(state.offline).toBe(true);
    expect(state.error).toBeNull();
  });

  it('cache + API error (5xx): still banner, never passed off as fresh', async () => {
    writeSnapshot('k', ['stari'], 1000);
    const { state, sink } = createSink<string[]>();
    await runResource({
      key: 'k',
      load: () => Promise.reject(serverDown),
      errorMessage: 'greska',
      mode: 'refresh',
      gate: openGate(),
      sink,
    });
    expect(state.data).toEqual(['stari']);
    expect(state.offline).toBe(true);
    expect(state.error).toBeNull();
  });

  it('no cache + network down: keeps the existing error message, no data', async () => {
    const { state, sink } = createSink<string[]>();
    await runResource({
      key: 'k',
      load: () => Promise.reject(networkDown),
      errorMessage: 'greska',
      mode: 'initial',
      gate: openGate(),
      sink,
    });
    expect(state.data).toBeNull();
    expect(state.error).toBe('Nema internet konekcije i nema sačuvanih podataka.');
  });

  it('no cache + API error: keeps the screen error message', async () => {
    const { state, sink } = createSink<string[]>();
    await runResource({
      key: 'k',
      load: () => Promise.reject(serverDown),
      errorMessage: 'greska',
      mode: 'initial',
      gate: openGate(),
      sink,
    });
    expect(state.data).toBeNull();
    expect(state.offline).toBe(false);
    expect(state.error).toBe('greska');
  });

  it('a later success clears the banner and replaces the data', async () => {
    writeSnapshot('k', ['stari'], 1000);
    const { state, sink } = createSink<string[]>();
    const gate = openGate();
    await runResource({
      key: 'k',
      load: () => Promise.reject(networkDown),
      errorMessage: 'greska',
      mode: 'initial',
      gate,
      sink,
    });
    expect(state.offline).toBe(true);
    await runResource({
      key: 'k',
      load: () => Promise.resolve(['novi']),
      errorMessage: 'greska',
      mode: 'refresh',
      gate,
      sink,
      now: () => 5000,
    });
    expect(state.offline).toBe(false);
    expect(state.data).toEqual(['novi']);
    expect(state.lastUpdatedAt).toBe(5000);
  });
});

function openGate(): CommitGate {
  const gate = new CommitGate();
  gate.open();
  return gate;
}
