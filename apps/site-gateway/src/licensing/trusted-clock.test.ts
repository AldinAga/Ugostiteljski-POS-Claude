import Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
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
});
