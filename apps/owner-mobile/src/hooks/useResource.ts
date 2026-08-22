import { useCallback, useEffect, useRef, useState } from 'react';
import { isOfflineError } from '../utils/freshness';
import { readSnapshot, writeSnapshot } from '../utils/snapshotCache';

/**
 * Shared data-loading state machine for the owner-mobile data screens.
 *
 * Gives every data-backed screen the same four surfaces the review bar asks
 * for — loading / empty / error / offline-with-cached-data — plus the
 * `lastUpdatedAt` timestamp Phase 6 §38 requires, instead of each screen
 * re-implementing a bare spinner.
 *
 * The interesting parts (offline classification, freshness labelling, snapshot
 * storage) live in ../utils/freshness.ts and ../utils/snapshotCache.ts as pure
 * modules so they are unit-testable without a React renderer.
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
}

export function useResource<T>({
  key,
  load,
  errorMessage,
  enabled = true,
}: UseResourceOptions<T>): UseResourceResult<T> {
  const cached = enabled ? readSnapshot<T>(key) : null;

  const [data, setData] = useState<T | null>(cached ? cached.data : null);
  const [lastUpdatedAt, setLastUpdatedAt] = useState<number | null>(
    cached ? cached.fetchedAt : null
  );
  const [loading, setLoading] = useState(enabled && !cached);
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [offline, setOffline] = useState(false);

  // Keep the latest loader without making it an effect dependency: callers
  // build it inline, so it is a new function identity on every render.
  const loadRef = useRef(load);
  loadRef.current = load;
  const errorRef = useRef(errorMessage);
  errorRef.current = errorMessage;

  const run = useCallback(
    async (mode: 'initial' | 'refresh') => {
      if (!enabled) return;
      if (mode === 'refresh') setRefreshing(true);

      try {
        const result = await loadRef.current();
        const now = Date.now();
        writeSnapshot(key, result, now);
        setData(result);
        setLastUpdatedAt(now);
        setError(null);
        setOffline(false);
      } catch (err) {
        const wasOffline = isOfflineError(err);
        setOffline(wasOffline);
        const snapshot = readSnapshot<T>(key);
        if (snapshot) {
          // §39: keep showing the last good snapshot, clearly labelled.
          setData(snapshot.data);
          setLastUpdatedAt(snapshot.fetchedAt);
          setError(null);
        } else {
          setError(
            wasOffline
              ? 'Nema internet konekcije i nema sacuvanih podataka.'
              : errorRef.current
          );
        }
      } finally {
        setLoading(false);
        setRefreshing(false);
      }
    },
    [enabled, key]
  );

  useEffect(() => {
    if (!enabled) {
      setLoading(false);
      return;
    }
    const snapshot = readSnapshot<T>(key);
    if (snapshot) {
      setData(snapshot.data);
      setLastUpdatedAt(snapshot.fetchedAt);
      setLoading(false);
    } else {
      setData(null);
      setLastUpdatedAt(null);
      setLoading(true);
    }
    void run('initial');
  }, [enabled, key, run]);

  const reload = useCallback(async () => {
    setLoading(true);
    await run('initial');
  }, [run]);

  const refresh = useCallback(() => run('refresh'), [run]);

  return { data, loading, refreshing, error, offline, lastUpdatedAt, reload, refresh };
}
