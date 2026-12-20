import type Database from 'better-sqlite3';

/**
 * What the cloud last told this gateway about itself: demo or live.
 *
 * A demo gateway must NEVER reach a real fiscal provider (PFR/SEF), whatever its fiscal profile
 * says. The cloud is the source of truth (tenants.is_demo); the gateway only mirrors the answer it
 * got and fails closed when it has no usable one.
 *
 * One answer per gateway, not per location: the cloud reads tenant and location from this device's
 * own row, and the `locationId` in its answer is deliberately ignored here. A gateway serves one
 * location, and a decision keyed by an id the answer supplied would let a wrong id move it.
 */

/**
 * How long a confirmed live answer keeps counting without a fresh one. 72 h bridges a weekend
 * outage of the internet link, which must not stop a real restaurant from fiscalizing. Past it the
 * gateway is treated as unconfirmed again.
 * shortcut: compared against the local clock, so setting the clock FORWARD ends it early (safe) and
 * a clock that was behind when the answer was stored reads as expired; move to the licence
 * manager's trusted clock if that ever matters.
 */
export const LIVE_STATUS_TTL_MS = 72 * 60 * 60 * 1000;

/**
 * Thrown when the gateway has no usable demo/live answer. It is NOT a delivery failure: no request
 * was made, so the document must wait without spending one of its attempts.
 */
export class FiscalModeUnconfirmedError extends Error {
  constructor(readonly reason: 'unconfirmed' | 'expired') {
    super(
      'Fiskalni režim nepoznat: cloud nije potvrdio da je lokacija stvarna; račun čeka potvrdu'
    );
    this.name = 'FiscalModeUnconfirmedError';
  }
}

/**
 * Reads the cloud's `{ isDemo, fiscalProvider }` answer into "is this gateway demo". Live only when
 * the cloud says `isDemo:false` AND `fiscalProvider:'live'`; every other combination (including a
 * missing or unknown provider) counts as demo. A body whose `isDemo` is not a boolean is not an
 * answer at all and throws, so the caller treats it like an unreachable cloud.
 */
export function parseProviderMode(body: unknown): boolean {
  if (typeof body !== 'object' || body === null) throw new Error('provider-mode: unreadable body');
  const { isDemo, fiscalProvider } = body as Record<string, unknown>;
  if (typeof isDemo !== 'boolean') throw new Error('provider-mode: isDemo is not a boolean');
  return !(isDemo === false && fiscalProvider === 'live');
}

export type MockReason = 'demo' | 'unconfirmed' | 'expired';

export type LocationVerdict = { real: true } | { real: false; reason: MockReason };

export class FiscalLocationState {
  constructor(
    private readonly db: Database.Database,
    private readonly now: () => number = Date.now
  ) {}

  /** Stores the cloud's answer. A live answer refreshes the TTL clock on every pull. */
  record(isDemo: boolean): void {
    this.db
      .prepare(
        `INSERT INTO fiscal_provider_mode (id, is_demo, confirmed_at) VALUES (1, ?, ?)
         ON CONFLICT(id) DO UPDATE SET
           is_demo = excluded.is_demo, confirmed_at = excluded.confirmed_at`
      )
      .run(isDemo ? 1 : 0, new Date(this.now()).toISOString());
  }

  /** May this gateway talk to a real fiscal provider right now? */
  verdict(): LocationVerdict {
    const row = this.db
      .prepare('SELECT is_demo, confirmed_at FROM fiscal_provider_mode WHERE id = 1')
      .get() as { is_demo: number; confirmed_at: string } | undefined;
    if (!row) return { real: false, reason: 'unconfirmed' };
    if (row.is_demo === 1) return { real: false, reason: 'demo' };
    const age = this.now() - Date.parse(row.confirmed_at);
    // NaN (unreadable timestamp) fails the comparison, so it lands on 'expired'. A negative age
    // means the clock was behind when the answer was stored (wrong RTC at boot); it must not
    // read as "fresh" and extend the window, so it is treated as expired too.
    if (!(age >= 0 && age <= LIVE_STATUS_TTL_MS)) return { real: false, reason: 'expired' };
    return { real: true };
  }

  /** True only when the cloud has said so: used to refuse a live profile on a demo gateway. */
  isKnownDemo(): boolean {
    const v = this.verdict();
    return !v.real && v.reason === 'demo';
  }
}
