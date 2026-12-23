import Database from 'better-sqlite3';
import { describe, expect, it } from 'vitest';
import { runMigrations } from '../../database/migrate.js';
import { LocalKdsService } from './local-kds.service.js';

const logger = { info: () => {}, warn: () => {} } as any;
const A = {
  tenantId: 'c1f0a9d2-0000-4000-8000-000000000001',
  locationId: 'c260640a-0f47-47d1-9402-0622a89dd3a5',
};
const STATION = '2943fda2-625d-4c51-9b03-6bdd2dd53587';

// Built exactly as cloud-api KdsService.getBoard returns it (kds.service.ts ~l.425-533): Date values
// serialise to ISO strings, ids are UUIDs, orderNumber is a number, a queued item is 'sent'.
function cloudBoard(nowMs: number, ageMs = 2 * 60_000) {
  const sentAt = new Date(nowMs - ageMs).toISOString();
  const mk = (id: string, name: string) => ({
    id,
    productName: name,
    variantName: null,
    quantity: 1,
    status: 'sent',
    kitchenStation: 'KUHINJA',
    note: null,
    seatNumber: null,
    course: 1,
    displayOrder: 0,
    sentAt,
    elapsedSeconds: 120,
    slaState: 'ok',
    modifiers: [],
  });
  const ord = (id: string, n: number, items: unknown[]) => ({
    orderId: id,
    orderNumber: n,
    status: 'in_progress',
    type: 'dine_in',
    guestCount: 2,
    tableId: '7a2e0b1c-1111-4222-8333-444455556666',
    tableName: 'Sto 4',
    areaName: 'Basta',
    note: null,
    openedAt: sentAt,
    elapsedSeconds: 120,
    slaState: 'ok',
    items,
    readyItems: [],
  });
  return JSON.stringify({
    station: {
      id: STATION,
      code: 'KUHINJA',
      name: 'Kuhinja',
      slaWarningSeconds: 300,
      slaCriticalSeconds: 600,
    },
    orders: [
      ord('11111111-aaaa-4aaa-8aaa-000000000061', 61, [
        mk('21111111-aaaa-4aaa-8aaa-000000000001', 'Cevapi'),
        mk('21111111-aaaa-4aaa-8aaa-000000000002', 'Pivo'),
      ]),
      ord('11111111-aaaa-4aaa-8aaa-000000000062', 62, [
        mk('21111111-aaaa-4aaa-8aaa-000000000003', 'Pljeskavica'),
        mk('21111111-aaaa-4aaa-8aaa-000000000004', 'Sok'),
      ]),
    ],
  });
}

const HOUR = 3_600_000;
const v29 = () => {
  // A real existing volume: the current schema minus what v30 added, stamped version 29.
  const db = new Database(':memory:');
  runMigrations(db);
  db.exec(`DROP TABLE kds_cloud_mirror_state; DROP TABLE kds_cloud_mirror_orders;
           DROP TABLE kds_cloud_mirror_items;
           DELETE FROM schema_version; INSERT INTO schema_version (version) VALUES (29);`);
  runMigrations(db);
  return db;
};

describe('mirror with the real cloud board shape and the real clock', () => {
  // The cloud board has no age cut: a ticket sent yesterday and never bumped is still on it, and
  // the live probe found state written with zero order and item rows.
  it.each([
    ['a fresh ticket', 2 * 60_000],
    ['a ticket still open since yesterday (20 h)', 20 * HOUR],
    ['a ticket open for three days', 72 * HOUR],
  ])('keeps 2 orders / 4 items and shows them when the cloud is gone: %s', (_name, age) => {
    const db = v29(); // also proves a migrated v29 file mirrors and reads
    const svc = new LocalKdsService(db, logger);
    expect(svc.mirrorCloudBoard(A, STATION, cloudBoard(Date.now(), age))).toBe(true);
    const rows = (t: string) =>
      (db.prepare(`SELECT COUNT(*) AS c FROM ${t}`).get() as { c: number }).c;
    expect({ o: rows('kds_cloud_mirror_orders'), i: rows('kds_cloud_mirror_items') }).toEqual({
      o: 2,
      i: 4,
    });
    const board = svc.board(A, { mirrorKey: STATION, stationId: [STATION, 'KUHINJA'] });
    expect(board.orders.flatMap((o) => o.items)).toHaveLength(4);
    db.close();
  });
});
