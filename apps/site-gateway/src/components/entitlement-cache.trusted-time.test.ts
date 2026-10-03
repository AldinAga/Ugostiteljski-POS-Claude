import Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { runMigrations } from '../database/migrate.js';
import { EntitlementCacheService } from './entitlement-cache.js';
import type { Config } from '../config/index.js';

/**
 * The trusted-time floor (getTrustedNow) used to move only on an entitlement fetch, so rolling
 * the OS clock back kept an employee assertion alive past its expires_at until the next snapshot.
 * Verified assertions now raise the floor with their cloud-signed issued_at.
 */
describe('EntitlementCacheService.observeTrustedTime', () => {
  let db: Database.Database;
  const logger = { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} } as any;
  const config = { TENANT_ID: 't1' } as unknown as Config;

  beforeEach(() => {
    db = new Database(':memory:');
    runMigrations(db);
  });
  afterEach(() => db.close());

  it('raises the floor, so a clock set back reads at least the observed cloud time', () => {
    const cache = new EntitlementCacheService(config, db, logger);
    const future = new Date(Date.now() + 3 * 60 * 60 * 1000);

    cache.observeTrustedTime(future);

    expect(cache.getTrustedNow().getTime()).toBeGreaterThanOrEqual(future.getTime());
  });

  it('never lowers the floor', () => {
    const cache = new EntitlementCacheService(config, db, logger);
    const later = new Date(Date.now() + 3 * 60 * 60 * 1000);
    cache.observeTrustedTime(later);
    cache.observeTrustedTime(new Date(Date.now() - 24 * 60 * 60 * 1000));

    expect(cache.getLastTrustedCentralTime()).toBe(later.toISOString());
  });

  it('persists the floor across a restart', () => {
    const later = new Date(Date.now() + 3 * 60 * 60 * 1000);
    new EntitlementCacheService(config, db, logger).observeTrustedTime(later);

    const restarted = new EntitlementCacheService(config, db, logger);

    expect(restarted.getLastTrustedCentralTime()).toBe(later.toISOString());
  });
});
