import Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { EMPTY_MEMORY, type VerifierMemory } from '@platform/licensing';
import { runMigrations } from '../database/migrate.js';
import { clampOccurredAt, OCCURRED_AT_TOLERANCE_MS, TrustedClock } from './trusted-clock.js';

describe('clampOccurredAt', () => {
  const NOW = 1_800_000_000_000;
  const FLOOR = NOW - 60 * 60 * 1000;
  const TOL = OCCURRED_AT_TOLERANCE_MS;

  it('keeps a time between the floor and the wall clock as it is', () => {
    expect(clampOccurredAt(NOW - 1000, NOW, FLOOR)).toBe(NOW - 1000);
  });

  it('lifts a time before the floor to the floor, exactly on it stays', () => {
    expect(clampOccurredAt(FLOOR - 1, NOW, FLOOR)).toBe(FLOOR);
    expect(clampOccurredAt(FLOOR, NOW, FLOOR)).toBe(FLOOR);
    expect(clampOccurredAt(FLOOR + 1, NOW, FLOOR)).toBe(FLOOR + 1);
  });

  it('caps a time past the wall clock at wall + tolerance, exactly on it stays', () => {
    expect(clampOccurredAt(NOW + TOL + 1, NOW, FLOOR)).toBe(NOW + TOL);
    expect(clampOccurredAt(NOW + TOL, NOW, FLOOR)).toBe(NOW + TOL);
    expect(clampOccurredAt(NOW + TOL - 1, NOW, FLOOR)).toBe(NOW + TOL - 1);
    expect(clampOccurredAt(NOW + 10 * TOL, NOW, FLOOR, 1000)).toBe(NOW + 1000);
  });

  it.each([
    ['NaN', Number.NaN],
    ['Infinity', Infinity],
    ['negative', -5],
    ['null', null],
    ['undefined', undefined],
  ])('a %s time means the wall clock', (_name, value) => {
    expect(clampOccurredAt(value, NOW, FLOOR)).toBe(NOW);
  });

  it('without a floor there is no lower bound', () => {
    expect(clampOccurredAt(5, NOW)).toBe(5);
    expect(clampOccurredAt(5, NOW, null)).toBe(5);
    expect(clampOccurredAt(5, NOW, Number.NaN)).toBe(5);
    expect(clampOccurredAt(Number.NaN, NOW, undefined)).toBe(NOW);
  });

  it('a wall clock behind the floor still never goes under the floor', () => {
    // Wall clock 2 tolerances behind the floor: even wall + tolerance is under it.
    expect(clampOccurredAt(NOW, FLOOR - 2 * TOL, FLOOR)).toBe(FLOOR);
    expect(clampOccurredAt(Number.NaN, FLOOR - 2 * TOL, FLOOR)).toBe(FLOOR);
  });
});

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

  it('getFloorMs is the floor alone: null before any trust, and blind to the wall clock', () => {
    let wall = new Date('2030-01-01T00:00:00Z');
    const clock = new TrustedClock(db, { now: () => wall });
    expect(clock.getFloorMs()).toBeNull();

    const seen = new Date('2026-06-01T10:00:00Z');
    clock.observeTrustedTime(seen);
    expect(clock.getFloorMs()).toBe(seen.getTime());

    // Wall clock far ahead or far behind: the floor does not move, unlike getTrustedNow.
    expect(clock.getTrustedNow().getTime()).toBe(wall.getTime());
    wall = new Date('2020-01-01T00:00:00Z');
    expect(clock.getFloorMs()).toBe(seen.getTime());
    expect(clock.getTrustedNow().getTime()).toBe(seen.getTime());
  });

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
});
