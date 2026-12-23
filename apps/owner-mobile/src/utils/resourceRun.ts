/**
 * The async half of ../hooks/useResource.ts, extracted as a pure module.
 *
 * WHY SEPARATE: the vitest harness here runs in plain node with no React
 * renderer (see vitest.config.ts), and this is the part that actually needed
 * fixing — so it lives next to freshness.ts and snapshotCache.ts, which were
 * split out for the same reason. The hook keeps only the React wiring.
 *
 * THE BUG THIS FIXES: `run()` used to await the loader and then unconditionally
 * setData(result). Nothing recorded which request the result belonged to, so on
 * AlertsScreen tapping "Sve" and then quickly "Kritično" left the screen
 * showing every severity if the first (slower) request resolved last — and
 * permanently, because nothing refetches. Same on ReportsScreen when switching
 * date range or location. A result arriving after the screen was popped also
 * wrote to unmounted state.
 */

import { isOfflineError } from './freshness';
import { classifyApiError } from '../api/apiErrors';
import { isFullLicenceLock, licenceLockCode, licenceLockMode } from '../licence/licenceLock';
import { isSnapshotExpired, readSnapshot, snapshotWipeEpoch, writeSnapshot } from './snapshotCache';

/**
 * Decides which in-flight request is allowed to write to the screen.
 *
 * Two independent conditions, deliberately separate:
 *  - LATEST WINS: every attempt takes a ticket, and only the newest ticket may
 *    commit. This is what makes an out-of-order resolution harmless. Note it is
 *    ordering by *start*, not by key — reload() and refresh() supersede an
 *    earlier attempt for the same key too, which is what the user means when
 *    they pull to refresh over a stalled load.
 *  - OPEN/CLOSED: the screen is mounted, or it is not. Reopenable rather than
 *    one-shot because React 18 StrictMode mounts, unmounts and remounts an
 *    effect in development; a one-shot "disposed" flag would leave the hook
 *    permanently unable to commit anything on the second mount.
 */
export class CommitGate {
  private latest = 0;
  private closed = false;

  /** Register a new attempt as the current one; returns its ticket. */
  begin(): number {
    this.latest += 1;
    return this.latest;
  }

  /** True while the screen is mounted. */
  get isOpen(): boolean {
    return !this.closed;
  }

  /** True when `ticket` is still the newest attempt AND the screen is mounted. */
  canCommit(ticket: number): boolean {
    return !this.closed && ticket === this.latest;
  }

  open(): void {
    this.closed = false;
  }

  close(): void {
    this.closed = true;
  }
}

/** The `useState` setters useResource hands over; anything shaped like this works. */
export interface ResourceSink<T> {
  setData(value: T | null): void;
  setLastUpdatedAt(value: number | null): void;
  setError(value: string | null): void;
  setOffline(value: boolean): void;
  setLoading(value: boolean): void;
  setRefreshing(value: boolean): void;
  setNotEntitled?(value: boolean): void;
}

export interface RunResourceOptions<T> {
  /** Cache/identity key — must already include every loader parameter. */
  key: string;
  load: () => Promise<T>;
  /**
   * Serbian message for a non-transport failure with no snapshot to fall back
   * on. Read at call time; these are per-screen constants, not per-render.
   */
  errorMessage: string;
  /**
   * 'background' is a periodic auto-refresh tick (Phase 6 §5's "polling
   * fallback"): it must update data/lastUpdatedAt/offline exactly like
   * 'refresh' so the freshness bar stays honest, but must NOT toggle
   * `setRefreshing` — that drives RefreshControl's native spinner, and
   * flashing it every poll interval (e.g. every 30s) reads as broken, not
   * "live". Only an explicit pull-to-refresh should show that spinner.
   */
  mode: 'initial' | 'refresh' | 'background';
  gate: CommitGate;
  sink: ResourceSink<T>;
  /** Injectable clock for tests. */
  now?: () => number;
}

export async function runResource<T>({
  key,
  load,
  errorMessage,
  mode,
  gate,
  sink,
  now = Date.now,
}: RunResourceOptions<T>): Promise<void> {
  const ticket = gate.begin();
  const epoch = snapshotWipeEpoch();
  if (mode === 'refresh') sink.setRefreshing(true);

  try {
    const result = await load();
    const at = now();
    // The snapshot store is keyed, so caching a SUPERSEDED response is still
    // correct and useful — it is the right answer for its own key, and the
    // user may well switch that filter back. Only an unmounted screen skips
    // the write, so a popped screen touches nothing at all.
    // A sign-out wipe since this request began means the response belongs to a
    // session that no longer exists: do not resurrect it on disk.
    if (gate.isOpen && epoch === snapshotWipeEpoch()) writeSnapshot(key, result, at);
    if (!gate.canCommit(ticket)) return;
    sink.setData(result);
    sink.setLastUpdatedAt(at);
    sink.setError(null);
    sink.setOffline(false);
    sink.setNotEntitled?.(false);
  } catch (err) {
    if (!gate.canCommit(ticket)) return;
    if (classifyApiError(err) === 'not_entitled') {
      // A plan limit is not a transient failure: showing yesterday's snapshot
      // would present data the tenant is no longer entitled to as merely stale.
      sink.setNotEntitled?.(true);
      sink.setOffline(false);
      sink.setData(null);
      sink.setError(null);
      return;
    }
    const lock = licenceLockCode(err);
    const wasOffline = isOfflineError(err);
    // Full lock (suspended, revoked, unknown reason) hides the cache too; every other failure keeps it.
    const fullLock = isFullLicenceLock() || (lock !== null && licenceLockMode(lock) === 'full');
    const snapshot = fullLock ? null : readSnapshot<T>(key, now());
    // Full lock wins over age: its message is 'Pristup je zaključan.', not 'prestari'.
    const tooOld = !fullLock && !snapshot && isSnapshotExpired(key, now());
    // A licence lock (402) takes this same path on purpose: the snapshot is kept and shown with
    // its "Podaci od" label, never deleted and never turned into an empty result.
    // "offline" means: what is on screen is NOT fresh from the server. That is
    // a transport failure, but also a 5xx while a snapshot is shown; otherwise
    // a failing API would leave cached numbers labelled as live.
    sink.setOffline(wasOffline || snapshot !== null);
    if (snapshot) {
      // §39: keep showing the last good snapshot, clearly labelled.
      sink.setData(snapshot.data);
      sink.setLastUpdatedAt(snapshot.fetchedAt);
      sink.setError(null);
    } else {
      if (tooOld || fullLock) {
        // Prestar snimak i puna blokada: nista iz kesa ne ostaje na ekranu.
        sink.setData(null);
        sink.setLastUpdatedAt(null);
      }
      sink.setError(
        fullLock
          ? 'Pristup je zaključan.'
          : tooOld
            ? 'Podaci su prestari, potrebna je veza.'
            : lock
              ? 'Nema sačuvanih podataka za ovaj prikaz.'
              : wasOffline
                ? 'Nema internet konekcije i nema sačuvanih podataka.'
                : errorMessage
      );
    }
  } finally {
    // Re-checked, not inherited from above: a superseded attempt must not clear
    // the spinner belonging to the request that replaced it.
    if (gate.canCommit(ticket)) {
      sink.setLoading(false);
      sink.setRefreshing(false);
    }
  }
}
