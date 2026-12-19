import type Database from 'better-sqlite3';

/**
 * What the cloud last told this gateway about each location: demo or live.
 *
 * A demo location must NEVER reach a real fiscal provider (PFR/SEF), whatever its fiscal profile
 * says. The cloud is the source of truth (tenants.is_demo); the gateway only mirrors the answer
 * it got on the heartbeat and fails closed when it has no usable answer.
 */

/**
 * How long a confirmed live answer keeps counting without a fresh one. 72 h bridges a weekend
 * outage of the internet link, which must not stop a real restaurant from fiscalizing. Past it the
 * location is treated as unconfirmed again.
 * shortcut: compared against the local clock, so setting the clock back extends it; move to the
 * licence manager's trusted clock if that ever matters.
 */
export const LIVE_STATUS_TTL_MS = 72 * 60 * 60 * 1000;

export interface FiscalLocationEntry {
  locationId: string;
  isDemo: boolean;
}

/**
 * Reads the cloud's per-location answer (`locationId`, `isDemo`, optional `fiscalProvider`).
 * Anything that is not a clearly formed entry is dropped (it then changes nothing), and an entry
 * that contradicts itself counts as demo:
 * `isDemo:false` is accepted only when `fiscalProvider` is absent or 'live'.
 */
export function parseFiscalLocations(raw: unknown): FiscalLocationEntry[] {
  if (!Array.isArray(raw)) return [];
  const entries: FiscalLocationEntry[] = [];
  for (const item of raw) {
    if (typeof item !== 'object' || item === null) continue;
    const { locationId, isDemo, fiscalProvider } = item as Record<string, unknown>;
    if (typeof locationId !== 'string' || locationId.length === 0) continue;
    if (typeof isDemo !== 'boolean') continue;
    const live = isDemo === false && (fiscalProvider === undefined || fiscalProvider === 'live');
    entries.push({ locationId, isDemo: !live });
  }
  return entries;
}

export type MockReason = 'demo' | 'unconfirmed' | 'expired';

export type LocationVerdict = { real: true } | { real: false; reason: MockReason };

export class FiscalLocationState {
  constructor(
    private readonly db: Database.Database,
    private readonly now: () => number = Date.now
  ) {}

  /** Stores the cloud's answer. A live answer refreshes the TTL clock on every heartbeat. */
  record(entries: FiscalLocationEntry[]): void {
    if (entries.length === 0) return;
    const upsert = this.db.prepare(
      `INSERT INTO fiscal_location_state (location_id, is_demo, confirmed_at)
       VALUES (?, ?, ?)
       ON CONFLICT(location_id) DO UPDATE SET
         is_demo = excluded.is_demo, confirmed_at = excluded.confirmed_at`
    );
    const confirmedAt = new Date(this.now()).toISOString();
    this.db.transaction(() => {
      for (const e of entries) upsert.run(e.locationId, e.isDemo ? 1 : 0, confirmedAt);
    })();
  }

  /** May this location talk to a real fiscal provider right now? */
  verdict(locationId: string): LocationVerdict {
    const row = this.db
      .prepare('SELECT is_demo, confirmed_at FROM fiscal_location_state WHERE location_id = ?')
      .get(locationId) as { is_demo: number; confirmed_at: string } | undefined;
    if (!row) return { real: false, reason: 'unconfirmed' };
    if (row.is_demo === 1) return { real: false, reason: 'demo' };
    const age = this.now() - Date.parse(row.confirmed_at);
    // NaN (unreadable timestamp) fails the comparison, so it lands on 'expired'.
    if (!(age <= LIVE_STATUS_TTL_MS)) return { real: false, reason: 'expired' };
    return { real: true };
  }

  /** True only when the cloud has said so: used to refuse a live profile on a demo location. */
  isKnownDemo(locationId: string): boolean {
    const v = this.verdict(locationId);
    return !v.real && v.reason === 'demo';
  }
}
