import Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { EMPTY_MEMORY, type VerifierMemory } from '@platform/licensing';
import { runMigrations } from '../database/migrate.js';
import { TrustedClock } from './trusted-clock.js';

/**
 * The trusted-time floor used to move only on an entitlement fetch, so rolling the OS clock back
 * kept an employee assertion alive past its expires_at until the next snapshot. Verified
 * assertions raise the floor with their cloud-signed issued_at, and the licence verifier's own
 * memory (server time from the heartbeat, the licence's issued_at) raises it too.
 */
describe('TrustedClock', () => {
  let db: Database.Database;

  beforeEach(() => {
    db = new Database(':memory:');
    runMigrations(db);
  });
  afterEach(() => db.close());

  it('raises the floor, so a clock set back reads at least the observed cloud time', () => {
    const clock = new TrustedClock(db);
    const future = new Date(Date.now() + 3 * 60 * 60 * 1000);

    clock.observeTrustedTime(future);

    expect(clock.getTrustedNow().getTime()).toBeGreaterThanOrEqual(future.getTime());
  });

  it('never lowers the floor', () => {
    const clock = new TrustedClock(db);
    const later = new Date(Date.now() + 3 * 60 * 60 * 1000);
    clock.observeTrustedTime(later);
    clock.observeTrustedTime(new Date(Date.now() - 24 * 60 * 60 * 1000));

    expect(clock.getLastTrustedTime()).toBe(later.toISOString());
  });

  it('persists the floor across a restart', () => {
    const later = new Date(Date.now() + 3 * 60 * 60 * 1000);
    new TrustedClock(db).observeTrustedTime(later);

    const restarted = new TrustedClock(db);

    expect(restarted.getLastTrustedTime()).toBe(later.toISOString());
  });

  it("counts the licence verifier's last server time as trusted", () => {
    const serverTime = new Date(Date.now() + 2 * 60 * 60 * 1000).toISOString();
    const memory: VerifierMemory = { ...EMPTY_MEMORY, lastServerTime: serverTime };
    const clock = new TrustedClock(db, { memory: () => memory });

    expect(clock.getLastTrustedTime()).toBe(serverTime);
    expect(clock.isRollbackSuspected()).toBe(true);
  });

  describe('the cloud anchor (cloud time + monotonic time)', () => {
    const HOUR = 60 * 60 * 1000;
    const DAY = 24 * HOUR;
    const CLOUD = Date.UTC(2027, 5, 1, 12, 0, 0);
    // A box whose wall clock and monotonic clock the test moves by hand.
    function rig(options: { floor?: number } = {}) {
      let wall = CLOUD;
      let mono = 1_000;
      const warn = vi.fn();
      const memory: VerifierMemory | null =
        options.floor === undefined
          ? null
          : { ...EMPTY_MEMORY, lastServerTime: new Date(options.floor).toISOString() };
      const clock = new TrustedClock(db, {
        memory: () => memory,
        now: () => new Date(wall),
        monotonicMs: () => mono,
        logger: { warn, info: vi.fn() },
      });
      return {
        clock,
        warn,
        setWall: (v: number) => (wall = v),
        advanceMono: (ms: number) => (mono += ms),
        setMono: (v: number) => (mono = v),
      };
    }

    it('with an anchor, "now" is the cloud time plus monotonic time and can be EARLIER than a wrong wall clock', () => {
      const { clock, setWall, advanceMono } = rig();
      expect(clock.anchorCloudTime(new Date(CLOUD))).toBe(true);
      advanceMono(10 * 60_000);
      setWall(CLOUD + 3 * HOUR); // the box clock runs 3 h ahead
      expect(clock.getTrustedNow().getTime()).toBe(CLOUD + 10 * 60_000);
      expect(clock.getAnchoredNow()?.getTime()).toBe(CLOUD + 10 * 60_000);
      expect(clock.isClockAnchored()).toBe(true);
    });

    it('without an anchor it is max(local clock, floor) exactly as before', () => {
      const { clock, setWall } = rig({ floor: CLOUD + HOUR });
      expect(clock.isClockAnchored()).toBe(false);
      expect(clock.getAnchoredNow()).toBeNull();
      expect(clock.getTrustedNow().getTime()).toBe(CLOUD + HOUR);
      setWall(CLOUD + 5 * HOUR);
      expect(clock.getTrustedNow().getTime()).toBe(CLOUD + 5 * HOUR);
    });

    it('a restart drops the anchor: a monotonic reading means nothing in a new process', () => {
      const a = rig();
      a.clock.anchorCloudTime(new Date(CLOUD));
      expect(a.clock.isClockAnchored()).toBe(true);
      const b = rig();
      expect(b.clock.isClockAnchored()).toBe(false);
    });

    it('a forged answer below the floor is refused and cannot pull "now" below the floor', () => {
      const floor = CLOUD + 2 * HOUR;
      const { clock, setWall } = rig({ floor });
      setWall(floor);
      expect(clock.anchorCloudTime(new Date(floor - 3 * HOUR))).toBe(false);
      expect(clock.isClockAnchored()).toBe(false);
      expect(clock.getTrustedNow().getTime()).toBeGreaterThanOrEqual(floor);
      // an anchor that was taken is not undone below the floor either
      expect(clock.anchorCloudTime(new Date(floor))).toBe(true);
      expect(clock.anchorCloudTime(new Date(floor - 1))).toBe(false);
      expect(clock.getTrustedNow().getTime()).toBeGreaterThanOrEqual(floor);
    });

    it('a time more than 24 h ahead of the clock and the floor is refused; 23 h is taken', () => {
      const { clock } = rig();
      expect(clock.anchorCloudTime(new Date(CLOUD + DAY + 1000))).toBe(false);
      expect(clock.isClockAnchored()).toBe(false);
      expect(clock.anchorCloudTime(new Date(CLOUD + 23 * HOUR))).toBe(true);
    });

    it('a later answer that is earlier than the running estimate does not step the clock back', () => {
      const { clock, advanceMono } = rig();
      clock.anchorCloudTime(new Date(CLOUD));
      advanceMono(HOUR);
      const before = clock.getTrustedNow().getTime(); // CLOUD + 1 h
      // the cloud says CLOUD + 10 min (above the floor, below what we already handed out)
      expect(clock.anchorCloudTime(new Date(CLOUD + 10 * 60_000))).toBe(true);
      expect(clock.getTrustedNow().getTime()).toBeGreaterThanOrEqual(before);
    });

    it('after 7 days without a fresh answer the anchor is dropped, with a warning: back to local clock and floor', () => {
      const { clock, setWall, advanceMono, warn } = rig({ floor: CLOUD });
      clock.anchorCloudTime(new Date(CLOUD));
      advanceMono(7 * DAY); // exactly 7 days still counts
      expect(clock.isClockAnchored()).toBe(true);
      advanceMono(1);
      setWall(CLOUD + 8 * DAY);
      expect(clock.isClockAnchored()).toBe(false);
      expect(warn).toHaveBeenCalledTimes(1);
      expect(clock.getTrustedNow().getTime()).toBe(CLOUD + 8 * DAY);
      expect(clock.getStatus()).toMatchObject({ anchored: false, source: 'wall-clock' });
    });

    it('a monotonic source that goes backwards drops the anchor', () => {
      const { clock, setMono } = rig();
      clock.anchorCloudTime(new Date(CLOUD));
      setMono(0);
      expect(clock.isClockAnchored()).toBe(false);
    });

    it('without an anchor a wall clock that jumped ahead once does not pin the clock there', () => {
      const { clock, setWall } = rig();
      setWall(CLOUD + 10 * DAY);
      expect(clock.getTrustedNow().getTime()).toBe(CLOUD + 10 * DAY);
      setWall(CLOUD);
      expect(clock.getTrustedNow().getTime()).toBe(CLOUD);
    });

    it('a floor raised after the anchor (a verified assertion issued later) lifts the anchored clock', () => {
      const { clock, advanceMono } = rig();
      clock.anchorCloudTime(new Date(CLOUD));
      advanceMono(60_000);
      clock.observeTrustedTime(new Date(CLOUD + 2 * HOUR));
      expect(clock.getTrustedNow().getTime()).toBeGreaterThanOrEqual(CLOUD + 2 * HOUR);
    });

    it('getStatus reports the anchor age', () => {
      const { clock, advanceMono } = rig();
      expect(clock.getStatus()).toEqual({
        anchored: false,
        anchorAgeMs: null,
        source: 'wall-clock',
      });
      clock.anchorCloudTime(new Date(CLOUD));
      advanceMono(5000);
      expect(clock.getStatus()).toEqual({
        anchored: true,
        anchorAgeMs: 5000,
        source: 'cloud-anchor',
      });
    });
  });
});
