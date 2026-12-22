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

/**
 * An anchor older than this is dropped: the monotonic clock drifts (about 10 s a day at 100 ppm)
 * and on some systems it does not count time the machine spent asleep, so the estimate would
 * lag. Past it the clock falls back to max(local clock, floor), loudly.
 */
const MAX_ANCHOR_AGE_MS = 7 * 24 * 60 * 60 * 1000;
/** Same limit LicenceManager applies to a heartbeat serverTime: further ahead is a glitch or forgery. */
const MAX_ANCHOR_LEAD_MS = 24 * 60 * 60 * 1000;

export interface TrustedClockOptions {
  /** The licence verifier's persisted memory: its lastServerTime and maxIssuedAt are trusted. */
  memory?: () => VerifierMemory | null;
  now?: () => Date;
  /** Monotonic milliseconds (default performance.now); a test injects it. */
  monotonicMs?: () => number;
  logger?: { warn: (...args: any[]) => void; info: (...args: any[]) => void };
}

export interface ClockStatus {
  anchored: boolean;
  /** Milliseconds since the last accepted cloud time, or null when there is none. */
  anchorAgeMs: number | null;
  source: 'cloud-anchor' | 'wall-clock';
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
  private readonly monotonicMs: () => number;
  private readonly logger?: TrustedClockOptions['logger'];
  /**
   * The newest fresh cloud time and the monotonic reading when it arrived. Held in memory only: a
   * monotonic reading means nothing after a restart, so persisting it would be a lie.
   */
  private anchor: { cloudMs: number; mono: number } | null = null;
  /** The largest value handed out by this process, so the clock never steps back. */
  private lastReturnedMs = Number.NEGATIVE_INFINITY;
  private warnedExpired = false;

  constructor(
    private readonly db: Database.Database,
    options: TrustedClockOptions = {}
  ) {
    this.memory = options.memory ?? (() => null);
    this.now = options.now ?? (() => new Date());
    this.monotonicMs = options.monotonicMs ?? (() => performance.now());
    this.logger = options.logger;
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
   * Takes a fresh cloud time as the anchor: from here on "now" is that time plus the monotonic time
   * that has passed, which a wrong or set-back local clock cannot move. Call it only with a time
   * that came from an authenticated answer (the signed/TLS licence heartbeat), never with a
   * header or a time the local box could have written. Returns whether it was taken.
   *
   * Refused: not a time; below the floor (a forged or stale answer must not pull "now" below what
   * a trusted party already vouched for); more than 24 h ahead of everything else we trust.
   */
  anchorCloudTime(at: Date): boolean {
    const ms = at.getTime();
    if (Number.isNaN(ms)) return false;
    const floor = this.getLastTrustedTime();
    const floorMs = floor ? Date.parse(floor) : Number.NEGATIVE_INFINITY;
    if (ms < floorMs) {
      this.logger?.warn(
        { at: at.toISOString(), floor },
        'Cloud time is below the trusted floor; not used as the clock anchor'
      );
      return false;
    }
    const reference = Math.max(this.now().getTime(), floorMs);
    if (ms > reference + MAX_ANCHOR_LEAD_MS) {
      this.logger?.warn({ at: at.toISOString() }, 'Cloud time is more than 24 h ahead; ignored');
      return false;
    }
    this.anchor = { cloudMs: ms, mono: this.monotonicMs() };
    this.warnedExpired = false;
    return true;
  }

  /** True while a fresh anchor (accepted in the last 7 days of monotonic time) is in force. */
  isClockAnchored(): boolean {
    return this.anchoredEstimateMs() !== null;
  }

  /** The anchored estimate, or null with no fresh anchor. Never below the floor or an earlier answer. */
  getAnchoredNow(): Date | null {
    const estimate = this.anchoredEstimateMs();
    return estimate === null ? null : new Date(this.noStepBack(estimate));
  }

  getStatus(): ClockStatus {
    const anchored = this.isClockAnchored();
    return {
      anchored,
      anchorAgeMs: this.anchor ? Math.max(0, this.monotonicMs() - this.anchor.mono) : null,
      source: anchored ? 'cloud-anchor' : 'wall-clock',
    };
  }

  private anchoredEstimateMs(): number | null {
    if (!this.anchor) return null;
    const elapsed = this.monotonicMs() - this.anchor.mono;
    if (elapsed < 0 || elapsed > MAX_ANCHOR_AGE_MS) {
      // elapsed < 0: the monotonic source went backwards, so the anchor cannot be trusted.
      if (!this.warnedExpired) {
        this.warnedExpired = true;
        this.logger?.warn(
          { anchorAgeMs: elapsed },
          'Clock anchor expired; falling back to the local clock and the trusted floor'
        );
      }
      this.anchor = null;
      return null;
    }
    const floor = this.getLastTrustedTime();
    const estimate = this.anchor.cloudMs + elapsed;
    return floor ? Math.max(estimate, Date.parse(floor)) : estimate;
  }

  private noStepBack(ms: number): number {
    this.lastReturnedMs = Math.max(this.lastReturnedMs, ms);
    return this.lastReturnedMs;
  }

  /**
   * With a fresh anchor: cloud time plus monotonic time, which MAY be earlier than the local clock
   * (a wrong clock running ahead no longer wins). Without one: max(local clock, trusted floor), as
   * before. Anchored values never step back within a process.
   */
  getTrustedNow(): Date {
    const anchored = this.anchoredEstimateMs();
    if (anchored !== null) return new Date(this.noStepBack(anchored));
    const local = this.now().getTime();
    const floor = this.getLastTrustedTime();
    // Not recorded in lastReturnedMs: a wall clock that jumped ahead once must not pin the unanchored
    // clock there for the rest of the process (that is how it behaved before the anchor existed).
    return new Date(floor ? Math.max(local, Date.parse(floor)) : local);
  }

  /** True when the local clock is more than the slack behind the trusted floor. */
  isRollbackSuspected(): boolean {
    const floor = this.getLastTrustedTime();
    if (!floor) return false;
    return this.now().getTime() + ROLLBACK_SLACK_MS < Date.parse(floor);
  }
}
