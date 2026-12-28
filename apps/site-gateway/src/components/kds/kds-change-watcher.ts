import type Database from 'better-sqlite3';

/**
 * Tells the local kitchen socket which orders changed in the gateway's own kitchen table.
 *
 * It looks at the data instead of hooking every writer: a bump, a recall, a void from the till, a
 * dish sent to the kitchen and a cloud snapshot applied all end in local_kds_items, written from
 * five places, and a hook in each would miss the sixth. One timer samples a small fingerprint per
 * row for every location that has a listener and reports the orders whose rows differ from the last
 * sample. The timer runs only while someone listens.
 *
 * shortcut: a poll every 500 ms against SQLite, bounded to the last 48 h of rows (a kitchen has a
 * few hundred); upgrade to an event from the writers if a gateway ever serves thousands of rows.
 */

export interface WatchScope {
  tenantId: string;
  locationId: string;
}

export interface KdsChangeWatcherOptions {
  intervalMs?: number;
  /** Clock in ms, a seam for tests. */
  now?: () => number;
}

const DEFAULT_INTERVAL_MS = 500;
const WINDOW_MS = 48 * 60 * 60 * 1000;

interface Row {
  item_id: string;
  local_order_id: string;
  fp: string;
}

interface Place {
  scope: WatchScope;
  /** item id -> { order, fingerprint } at the last sample. */
  last: Map<string, { order: string; fp: string }>;
  listeners: Set<(orderIds: string[]) => void>;
}

export class KdsChangeWatcher {
  private readonly places = new Map<string, Place>();
  private timer: ReturnType<typeof setInterval> | null = null;
  private readonly intervalMs: number;
  private readonly now: () => number;

  constructor(
    private readonly db: Database.Database,
    options: KdsChangeWatcherOptions = {}
  ) {
    this.intervalMs = options.intervalMs ?? DEFAULT_INTERVAL_MS;
    this.now = options.now ?? (() => Date.now());
  }

  /** Starts reporting changes of this location to `onChange`; returns the function that stops it. */
  watch(scope: WatchScope, onChange: (orderIds: string[]) => void): () => void {
    const key = `${scope.tenantId}|${scope.locationId}`;
    let place = this.places.get(key);
    if (!place) {
      let last = new Map<string, { order: string; fp: string }>();
      try {
        last = this.sample(scope);
      } catch {
        // Unreadable now: the first tick takes the baseline, nothing is reported for it twice.
      }
      place = { scope, last, listeners: new Set() };
      this.places.set(key, place);
    }
    place.listeners.add(onChange);
    this.ensureTimer();
    return () => {
      const current = this.places.get(key);
      if (!current) return;
      current.listeners.delete(onChange);
      if (current.listeners.size === 0) this.places.delete(key);
      if (this.places.size === 0) this.stopTimer();
    };
  }

  /** One sampling round. The timer calls it; tests call it directly. */
  tick(): void {
    for (const place of this.places.values()) {
      let next: Map<string, { order: string; fp: string }>;
      try {
        next = this.sample(place.scope);
      } catch {
        // A locked or busy database is not a change: look again on the next round.
        continue;
      }
      const changed = new Set<string>();
      for (const [item, now] of next) {
        const before = place.last.get(item);
        if (!before || before.fp !== now.fp) changed.add(now.order);
      }
      // A row that left the window or was removed changes the order it belonged to.
      for (const [item, before] of place.last) if (!next.has(item)) changed.add(before.order);
      place.last = next;
      if (changed.size === 0) continue;
      for (const listener of [...place.listeners]) {
        try {
          listener([...changed]);
        } catch {
          // One broken listener must not stop the others or the timer.
        }
      }
    }
  }

  private sample(scope: WatchScope): Map<string, { order: string; fp: string }> {
    const since = new Date(this.now() - WINDOW_MS).toISOString();
    const rows = this.db
      .prepare(
        `SELECT item_id, local_order_id,
                status || '|' || local_revision || '|' || pending_sync || '|' ||
                COALESCE(station_id, '') || '|' || COALESCE(ready_at, '') || '|' ||
                COALESCE(cancelled_at, '') AS fp
         FROM local_kds_items
         WHERE tenant_id = ? AND location_id = ? AND sent_at >= ?`
      )
      .all(scope.tenantId, scope.locationId, since) as Row[];
    const map = new Map<string, { order: string; fp: string }>();
    for (const r of rows) map.set(r.item_id, { order: r.local_order_id, fp: r.fp });
    return map;
  }

  private ensureTimer(): void {
    if (this.timer) return;
    this.timer = setInterval(() => this.tick(), this.intervalMs);
    if (typeof this.timer.unref === 'function') this.timer.unref();
  }

  private stopTimer(): void {
    if (!this.timer) return;
    clearInterval(this.timer);
    this.timer = null;
  }
}
