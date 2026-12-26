import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { AppState, type AppStateStatus } from 'react-native';
import { readSnapshot } from '../utils/snapshotCache';
import { CommitGate, runResource } from '../utils/resourceRun';
import { snapshotKey } from '../utils/snapshotScope';
import { useAuth } from '../stores/AuthContext';
import { checkLicenceStatus } from '../licence/checkLicenceStatus';
import { isFullLicenceLock, subscribeLicenceLock } from '../licence/licenceLock';

/**
 * Shared data-loading state machine for the owner-mobile data screens.
 *
 * Gives every data-backed screen the same four surfaces the review bar asks
 * for — loading / empty / error / offline-with-cached-data — plus the
 * `lastUpdatedAt` timestamp Phase 6 §38 requires, instead of each screen
 * re-implementing a bare spinner.
 *
 * The interesting parts (offline classification, freshness labelling, snapshot
 * storage, and the load/commit sequence itself) live in ../utils/freshness.ts,
 * ../utils/snapshotCache.ts and ../utils/resourceRun.ts as pure modules so they
 * are unit-testable without a React renderer. What remains here is React
 * wiring: state, the loader ref, and the mount lifetime of the commit gate.
 */
export interface UseResourceResult<T> {
  data: T | null;
  /** First load with nothing to show yet. */
  loading: boolean;
  /** Pull-to-refresh in flight over already-rendered data. */
  refreshing: boolean;
  /** Fatal: request failed and there is no cached snapshot to fall back on. */
  error: string | null;
  /** Last attempt failed for transport reasons (see §39). */
  offline: boolean;
  lastUpdatedAt: number | null;
  /** The tenant's plan does not include this module (ModuleGuard 403). */
  notEntitled: boolean;
  reload: () => Promise<void>;
  refresh: () => Promise<void>;
}

export interface UseResourceOptions<T> {
  /**
   * Cache/identity key. MUST include every parameter the loader depends on
   * (location, date range, ...) so changing a filter refetches instead of
   * showing another query's snapshot.
   */
  key: string;
  load: () => Promise<T>;
  /** Serbian message shown when the request fails and no snapshot exists. */
  errorMessage: string;
  /** When false the loader is not run (e.g. no location picked yet). */
  enabled?: boolean;
  /**
   * Phase 6 §5 polling fallback — re-fetch on this interval while the app is
   * foregrounded, silently (see runResource's 'background' mode doc comment).
   * Undefined/0 = no auto-refresh, the pre-existing pull-to-refresh-only
   * behaviour. Paused while the app is backgrounded (no point burning battery
   * refreshing a screen nobody can see) and fires one immediate background
   * refresh the moment the app returns to foreground, since "was away 20
   * minutes" is exactly the case DataFreshnessBar's staleness label exists for.
   */
  refreshIntervalMs?: number;
}

export function useResource<T>({
  key: callerKey,
  load,
  errorMessage,
  enabled: callerEnabled = true,
  refreshIntervalMs,
}: UseResourceOptions<T>): UseResourceResult<T> {
  // Cache entries belong to one tenant+user; with nobody signed in there is no
  // key, so nothing is read from or written to the cache.
  const { user } = useAuth();
  const key = snapshotKey(user, callerKey) ?? '';
  const enabled = callerEnabled && key !== '';
  // Full licence lock: no cached numbers, no new request, on screens without polling too.
  const locked = useSyncExternalStore(subscribeLicenceLock, isFullLicenceLock, isFullLicenceLock);
  const cached = enabled && !locked ? readSnapshot<T>(key) : null;

  const [data, setData] = useState<T | null>(cached ? cached.data : null);
  const [lastUpdatedAt, setLastUpdatedAt] = useState<number | null>(
    cached ? cached.fetchedAt : null
  );
  const [loading, setLoading] = useState(enabled && !cached);
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // True while the data on screen came from the cache; cleared only by a
  // successful load (see runResource), never by time passing.
  const [offline, setOffline] = useState(cached !== null);
  const [notEntitled, setNotEntitled] = useState(false);

  // Keep the latest loader without making it an effect dependency: callers
  // build it inline, so it is a new function identity on every render.
  const loadRef = useRef(load);
  loadRef.current = load;
  const errorRef = useRef(errorMessage);
  errorRef.current = errorMessage;

  // One gate per mounted hook. Created lazily so a re-render does not allocate
  // a throwaway, and never recreated on a key change — superseding an
  // in-flight request for the old key is exactly what its ticket counter is
  // for. Note this does NOT interfere with the synchronous readSnapshot()
  // above: the gate only ever guards writes that happen after an await.
  const gateRef = useRef<CommitGate | null>(null);
  if (gateRef.current === null) gateRef.current = new CommitGate();

  // Declared before the loading effect so the gate is open again by the time
  // that effect fires (React 18 StrictMode remounts effects in development).
  useEffect(() => {
    const gate = gateRef.current!;
    gate.open();
    return () => gate.close();
  }, []);

  const run = useCallback(
    async (mode: 'initial' | 'refresh' | 'background') => {
      if (!enabled) return;
      if (isFullLicenceLock()) {
        // Retry / pull-to-refresh under a full lock asks the licence, not the resource; a lifted
        // lock flips `locked` and the loading effect reloads. Silent background ticks stay quiet.
        if (mode !== 'background') await checkLicenceStatus();
        return;
      }
      await runResource<T>({
        key,
        mode,
        gate: gateRef.current!,
        load: () => loadRef.current(),
        errorMessage: errorRef.current,
        sink: {
          setData,
          setLastUpdatedAt,
          setError,
          setOffline,
          setLoading,
          setRefreshing,
          setNotEntitled,
        },
      });
    },
    [enabled, key]
  );

  useEffect(() => {
    if (!enabled || locked) {
      setLoading(false);
      return;
    }
    const snapshot = readSnapshot<T>(key);
    if (snapshot) {
      setData(snapshot.data);
      setLastUpdatedAt(snapshot.fetchedAt);
      setOffline(true);
      setLoading(false);
    } else {
      setOffline(false);
      setData(null);
      setLastUpdatedAt(null);
      setLoading(true);
    }
    void run('initial');
  }, [enabled, locked, key, run]);

  // Phase 6 §5 polling fallback. Ticks only while AppState is 'active' — a
  // plain setInterval would keep firing (and burning battery/data) while the
  // app is backgrounded, since RN timers are not automatically suspended.
  // On the transition BACK to 'active' it fires one immediate background
  // refresh rather than waiting up to a full interval, so returning to the
  // app after being away shows fresh data (or an honest "Podaci kasne") right
  // away instead of a silently stale one.
  useEffect(() => {
    if (!enabled || !refreshIntervalMs) return;

    let intervalId: ReturnType<typeof setInterval> | null = null;
    const startTicking = () => {
      if (intervalId !== null) return;
      intervalId = setInterval(() => void run('background'), refreshIntervalMs);
    };
    const stopTicking = () => {
      if (intervalId === null) return;
      clearInterval(intervalId);
      intervalId = null;
    };

    if (AppState.currentState === 'active') startTicking();

    const subscription = AppState.addEventListener('change', (nextState: AppStateStatus) => {
      if (nextState === 'active') {
        void run('background');
        startTicking();
      } else {
        stopTicking();
      }
    });

    return () => {
      stopTicking();
      subscription.remove();
    };
  }, [enabled, refreshIntervalMs, run]);

  const reload = useCallback(async () => {
    setLoading(true);
    await run('initial');
  }, [run]);

  const refresh = useCallback(() => run('refresh'), [run]);

  return {
    data: locked ? null : data,
    loading: locked ? false : loading,
    refreshing,
    error: locked ? 'Pristup je zaključan.' : error,
    offline,
    lastUpdatedAt: locked ? null : lastUpdatedAt,
    notEntitled,
    reload,
    refresh,
  };
}
