import type Database from 'better-sqlite3';
import type { VerifierMemory } from '@platform/licensing';

const FLOOR_KEY = 'last_trusted_central_time';
/**
 * How far behind the trusted floor the local clock may be before the gateway calls it a
 * rollback. Kept at the hour the entitlement cache used: this floor also carries cloud-api's
 * clock (employee assertions), and two independent servers' clocks plus the box's own drift
 * need more slack than the licence verifier's 10 minutes against Centralni admin alone.
 */
const ROLLBACK_SLACK_MS = 60 * 60 * 1000;

/** How far past the wall clock a till-reported event time may lie (two boxes' clocks drift). */
export const OCCURRED_AT_TOLERANCE_MS = 5 * 60 * 1000;

/**
 * Bounds the time a till says an event happened. Never later than the gateway's wall clock plus
 * the tolerance, and never earlier than the trusted floor (the last time Centralni admin or the
 * cloud vouched for): a till with its clock wrong cannot date an event in the future, or before
 * the licence existed. A missing, non-finite or negative `occurredAtMs` means "now" (the wall
 * clock, still raised to the floor); a missing or non-finite floor leaves no lower bound.
 * Pure on purpose: it reads no clock of its own and nothing else (licence expiry, hard lock,
 * assertions) depends on it. `nowWallMs` must be a finite number.
 */
export function clampOccurredAt(
  occurredAtMs: number | null | undefined,
  nowWallMs: number,
  floorMs?: number | null,
  toleranceMs: number = OCCURRED_AT_TOLERANCE_MS
): number {
  const floor = typeof floorMs === 'number' && Number.isFinite(floorMs) ? floorMs : -Infinity;
  const usable =
    typeof occurredAtMs === 'number' && Number.isFinite(occurredAtMs) && occurredAtMs >= 0;
  const capped = usable ? Math.min(occurredAtMs, nowWallMs + toleranceMs) : nowWallMs;
  return Math.max(capped, floor);
}

export interface TrustedClockOptions {
  /** The licence verifier's persisted memory: its lastServerTime and maxIssuedAt are trusted. */
  memory?: () => VerifierMemory | null;
  now?: () => Date;
}

/**
 * "Now" that a clock set back cannot rewind. The floor is the latest time a trusted party
 * vouched for: the licence verifier's memory (Centralni admin's heartbeat serverTime and the
 * signed licence issued_at) and the issued_at of every verified employee assertion (cloud-api).
 * The verifier memory is owned by LicenceManager; this class only reads it and keeps its own
 * assertion-fed floor in local_config, so the two never write the same field.
 */
export class TrustedClock {
  private observedFloor: string | null = null;
  private readonly memory: () => VerifierMemory | null;
  private readonly now: () => Date;

  constructor(
    private readonly db: Database.Database,
    options: TrustedClockOptions = {}
  ) {
    this.memory = options.memory ?? (() => null);
    this.now = options.now ?? (() => new Date());
    const row = this.db.prepare(`SELECT value FROM local_config WHERE key = ?`).get(FLOOR_KEY) as
      { value: string } | undefined;
    if (row?.value && !Number.isNaN(Date.parse(row.value))) this.observedFloor = row.value;
  }

  /**
   * Raises (never lowers) the floor with a cloud-signed timestamp seen elsewhere -- the
   * issued_at of a verified employee assertion -- so an OS clock set back cannot keep an expired
   * assertion valid offline.
   */
  observeTrustedTime(at: Date): void {
    const ms = at.getTime();
    if (Number.isNaN(ms)) return;
    const current = this.observedFloor ? Date.parse(this.observedFloor) : Number.NEGATIVE_INFINITY;
    if (!(ms > current)) return;
    this.observedFloor = at.toISOString();
    this.db
      .prepare(
        `INSERT INTO local_config (key, value, updated_at)
         VALUES (?, ?, datetime('now'))
         ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = datetime('now')`
      )
      .run(FLOOR_KEY, this.observedFloor);
  }

  /** The latest trusted instant from any source, or null before anything was ever trusted. */
  getLastTrustedTime(): string | null {
    const memory = this.memory();
    const candidates = [
      this.observedFloor,
      memory?.lastServerTime ?? null,
      memory?.maxIssuedAt ?? null,
    ]
      .filter((v): v is string => typeof v === 'string')
      .map((v) => ({ v, ms: Date.parse(v) }))
      .filter((c) => !Number.isNaN(c.ms));
    if (candidates.length === 0) return null;
    return candidates.reduce((a, b) => (b.ms > a.ms ? b : a)).v;
  }

  /**
   * The floor alone, in ms, or null before anything was ever trusted. Never mixed with the wall
   * clock: pass this (not getTrustedNow) as the `floorMs` of clampOccurredAt, otherwise every
   * earlier event time would be lifted to the wall clock.
   */
  getFloorMs(): number | null {
    const floor = this.getLastTrustedTime();
    return floor ? Date.parse(floor) : null;
  }

  /** max(local clock, trusted floor). */
  getTrustedNow(): Date {
    const local = this.now().getTime();
    const floor = this.getLastTrustedTime();
    return new Date(floor ? Math.max(local, Date.parse(floor)) : local);
  }

  /** True when the local clock is more than the slack behind the trusted floor. */
  isRollbackSuspected(): boolean {
    const floor = this.getLastTrustedTime();
    if (!floor) return false;
    return this.now().getTime() + ROLLBACK_SLACK_MS < Date.parse(floor);
  }
}
