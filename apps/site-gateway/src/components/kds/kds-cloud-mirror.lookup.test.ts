import Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { runMigrations } from '../../database/migrate.js';
import { findMirrorItem, findMirrorOrder } from './kds-cloud-mirror.js';

/**
 * findMirrorItem / findMirrorOrder answer "what did the cloud board last show of this item/order",
 * from ANY screen's copy. Two screens (station keys) copy the same item at different times, so the
 * answer must be the FRESHEST copy (by the time the copy was taken), and never another tenant's or
 * another location's row.
 */

const MINE = { tenantId: 'tenant-a', locationId: 'loc-a' };

describe('mirror lookups', () => {
  let db: Database.Database;

  function state(station: string, at: string, over: Partial<typeof MINE> = {}) {
    db.prepare(
      `INSERT OR REPLACE INTO kds_cloud_mirror_state (tenant_id, location_id, station_key, last_synced_at)
       VALUES (?, ?, ?, ?)`
    ).run(over.tenantId ?? 'tenant-a', over.locationId ?? 'loc-a', station, at);
  }
  function copy(
    station: string,
    status: 'sent' | 'preparing' | 'ready',
    sentAt: string,
    over: Partial<typeof MINE> & { orderNumber?: number; itemStation?: string } = {}
  ) {
    const tenant = over.tenantId ?? 'tenant-a';
    const location = over.locationId ?? 'loc-a';
    db.prepare(
      `INSERT OR REPLACE INTO kds_cloud_mirror_orders (tenant_id, location_id, station_key, order_id, order_json)
       VALUES (?, ?, ?, 'o-1', ?)`
    ).run(tenant, location, station, JSON.stringify({ orderNumber: over.orderNumber ?? 1 }));
    db.prepare(
      `INSERT INTO kds_cloud_mirror_items
         (tenant_id, location_id, station_key, item_id, order_id, status, item_json, sent_at, ready_at)
       VALUES (?, ?, ?, 'i-1', 'o-1', ?, ?, ?, ?)`
    ).run(
      tenant,
      location,
      station,
      status,
      JSON.stringify({ kitchenStation: over.itemStation ?? 'grill' }),
      sentAt,
      status === 'ready' ? sentAt : null
    );
  }

  beforeEach(() => {
    db = new Database(':memory:');
    runMigrations(db);
  });
  afterEach(() => db.close());

  it('the copy taken last wins, not the one with the latest sent_at', () => {
    // The older copy carries the later sent_at (a re-sent item), the newer copy is the truth.
    copy('', 'sent', '2026-12-22T10:05:00.000Z', { orderNumber: 1 });
    state('', '2026-12-22T10:10:00.000Z');
    copy('grill', 'ready', '2026-12-22T10:00:00.000Z', { orderNumber: 2 });
    state('grill', '2026-12-22T10:20:00.000Z');

    expect(findMirrorItem(db, MINE, 'i-1')).toMatchObject({ status: 'ready' });
    expect(findMirrorOrder(db, MINE, 'o-1')).toEqual({ orderNumber: 2 });
  });

  it('the answer does not depend on which copy was inserted first', () => {
    copy('grill', 'ready', '2026-12-22T10:00:00.000Z', { orderNumber: 2 });
    state('grill', '2026-12-22T10:20:00.000Z');
    copy('', 'sent', '2026-12-22T10:05:00.000Z', { orderNumber: 1 });
    state('', '2026-12-22T10:10:00.000Z');

    expect(findMirrorItem(db, MINE, 'i-1')).toMatchObject({ status: 'ready' });
    expect(findMirrorOrder(db, MINE, 'o-1')).toEqual({ orderNumber: 2 });
  });

  it("another tenant's and another location's copy is never returned", () => {
    copy('', 'ready', '2026-12-22T10:00:00.000Z', { tenantId: 'tenant-b' });
    state('', '2026-12-22T10:20:00.000Z', { tenantId: 'tenant-b' });
    copy('', 'ready', '2026-12-22T10:00:00.000Z', { locationId: 'loc-b' });
    state('', '2026-12-22T10:20:00.000Z', { locationId: 'loc-b' });

    expect(findMirrorItem(db, MINE, 'i-1')).toBeNull();
    expect(findMirrorOrder(db, MINE, 'o-1')).toBeNull();
  });

  it('with a copy of my own next to a foreign fresher one, mine is returned', () => {
    copy('', 'sent', '2026-12-22T10:00:00.000Z');
    state('', '2026-12-22T10:10:00.000Z');
    copy('grill', 'ready', '2026-12-22T10:00:00.000Z', { tenantId: 'tenant-b' });
    state('grill', '2026-12-22T10:50:00.000Z', { tenantId: 'tenant-b' });

    expect(findMirrorItem(db, MINE, 'i-1')).toMatchObject({ status: 'sent' });
  });
});
