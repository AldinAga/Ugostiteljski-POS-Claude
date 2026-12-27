import Database from 'better-sqlite3';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { runMigrations } from '../../database/migrate.js';
import {
  MIRROR_FINISHED_RETENTION_MINUTES,
  MIRROR_MAX_AGE_HOURS,
  MIRROR_MAX_ORDERS_PER_BOARD,
} from './kds-cloud-mirror.js';
import { LocalKdsService } from './local-kds.service.js';

const logger = { info: () => {}, warn: () => {} } as any;
const T0 = Date.parse('2026-12-22T10:00:00.000Z');
const at = (ms: number) => new Date(T0 + ms).toISOString();
const MIN = 60_000;
const HOUR = 3_600_000;

const A = { tenantId: 'tenant-a', locationId: 'loc-a' };

function item(id: string, over: Record<string, unknown> = {}) {
  return {
    id,
    productName: `Jelo ${id}`,
    variantName: null,
    quantity: 2,
    status: 'sent',
    kitchenStation: 'grill',
    note: 'bez luka',
    seatNumber: null,
    course: null,
    displayOrder: 1,
    sentAt: at(0),
    elapsedSeconds: 5,
    slaState: 'critical',
    modifiers: [{ id: 'm1', name: 'Kajmak', quantity: 1, priceDeltaMinor: 100 }],
    guestPhone: '+381601234567',
    ...over,
  };
}
function order(id: string, items: unknown[], readyItems: unknown[] = []) {
  return {
    orderId: id,
    // The cloud's order_number is an integer column and goes out as a JSON number.
    orderNumber: Number(id.replace(/\D/g, '') || 1) + 60,
    status: 'in_progress',
    type: 'dine_in',
    guestCount: 2,
    tableId: 'table-3',
    tableName: 'Sto 3',
    areaName: 'Basta',
    note: null,
    openedAt: at(0),
    guestName: 'Petar Petrovic',
    items,
    readyItems,
  };
}
const body = (orders: unknown[]) => JSON.stringify({ station: { id: 's', code: 'grill' }, orders });

describe('cloud board mirror (service level)', () => {
  let db: Database.Database;
  let nowMs: number;
  let svc: LocalKdsService;
  const board = (scope = A, key = 'grill') => svc.board(scope, { mirrorKey: key });
  const count = (table: string) =>
    (db.prepare(`SELECT COUNT(*) AS c FROM ${table}`).get() as { c: number }).c;

  beforeEach(() => {
    db = new Database(':memory:');
    runMigrations(db);
    nowMs = T0;
    svc = new LocalKdsService(db, logger, { now: () => new Date(nowMs) });
  });
  afterEach(() => db.close());

  it('shows exactly what the cloud board showed, with the sync time', () => {
    svc.mirrorCloudBoard(A, 'grill', body([order('o1', [item('i1')])]));
    const b = board();
    expect(b.lastSyncedAt).toBe(at(0));
    expect(b.mirrorEmpty).toBe(false);
    expect(b.orders).toHaveLength(1);
    expect(b.orders[0]).toMatchObject({
      orderId: 'o1',
      orderNumber: 61, // the same type the cloud board sent, not a UUID prefix
      mirrored: true,
      localOnly: false,
      tableName: 'Sto 3',
    });
    expect(b.orders[0].orderNumber).not.toBe('o1');
    expect(b.orders[0].items[0]).toMatchObject({
      id: 'i1',
      productName: 'Jelo i1',
      quantity: 2,
      status: 'sent',
      note: 'bez luka',
      mirrored: true,
      pendingSync: false,
      modifiers: [{ id: 'm1', name: 'Kajmak', quantity: 1, priceDeltaMinor: 100 }],
    });
  });

  it('a mirrored ready item ages from when it became ready, not from the send (T-042)', () => {
    svc.mirrorCloudBoard(
      A,
      'grill',
      body([
        order(
          'o1',
          [item('i1')],
          [item('i2', { status: 'ready', sentAt: at(0), readyAt: at(3 * MIN) })]
        ),
      ])
    );
    nowMs = T0 + 3 * MIN + 50_000;
    const o = board().orders[0];
    expect(o.readyItems[0]).toMatchObject({ id: 'i2', readyAt: at(3 * MIN), elapsedSeconds: 50 });
    expect(o.items[0].elapsedSeconds).toBe(230); // a waiting item still counts from the send
  });

  it('stores allow-listed fields only: no guest data from the answer ends up in the database', () => {
    svc.mirrorCloudBoard(A, 'grill', body([order('o1', [item('i1')])]));
    const dump = JSON.stringify([
      db.prepare('SELECT * FROM kds_cloud_mirror_orders').all(),
      db.prepare('SELECT * FROM kds_cloud_mirror_items').all(),
    ]);
    expect(dump).not.toContain('Petar');
    expect(dump).not.toContain('+3816');
  });

  it('mirrorEmpty is true only when the screen was never mirrored AND nothing local exists', () => {
    expect(board()).toMatchObject({ orders: [], lastSyncedAt: null, mirrorEmpty: true });
    // An empty cloud board is a real answer: the kitchen is quiet, not unknown.
    svc.mirrorCloudBoard(A, 'grill', body([]));
    expect(board()).toMatchObject({ orders: [], lastSyncedAt: at(0), mirrorEmpty: false });
    // Another station of the same location was never mirrored.
    expect(board(A, 'bar')).toMatchObject({ lastSyncedAt: null, mirrorEmpty: true });
  });

  it('lastSyncedAt moves with every good answer and stays when the answer is not a board', () => {
    svc.mirrorCloudBoard(A, 'grill', body([order('o1', [item('i1')])]));
    nowMs = T0 + 5 * MIN;
    expect(svc.mirrorCloudBoard(A, 'grill', '{"statusCode":502}')).toBe(false);
    expect(svc.mirrorCloudBoard(A, 'grill', 'not json')).toBe(false);
    expect(board().lastSyncedAt).toBe(at(0));
    expect(board().orders).toHaveLength(1); // the previous copy is untouched
    svc.mirrorCloudBoard(A, 'grill', body([order('o1', [item('i1')])]));
    expect(board().lastSyncedAt).toBe(at(5 * MIN));
  });

  it('a good answer replaces the copy: what left the cloud board leaves the mirror', () => {
    svc.mirrorCloudBoard(
      A,
      'grill',
      body([order('o1', [item('i1'), item('i2')]), order('o2', [item('i3')])])
    );
    svc.mirrorCloudBoard(A, 'grill', body([order('o1', [item('i1', { status: 'preparing' })])]));
    const b = board();
    expect(b.orders.map((o) => o.orderId)).toEqual(['o1']);
    expect(b.orders[0].items.map((i) => [i.id, i.status])).toEqual([['i1', 'preparing']]);
    expect(count('kds_cloud_mirror_items')).toBe(1);
    expect(count('kds_cloud_mirror_orders')).toBe(1);
  });

  it('is scoped by tenant, by location and by station key: nothing leaks across them', () => {
    svc.mirrorCloudBoard(A, 'grill', body([order('o-a', [item('i-a')])]));
    svc.mirrorCloudBoard(
      { tenantId: 'tenant-b', locationId: 'loc-a' },
      'grill',
      body([order('o-b', [item('i-b')])])
    );
    svc.mirrorCloudBoard(
      { tenantId: 'tenant-a', locationId: 'loc-b' },
      'grill',
      body([order('o-c', [item('i-c')])])
    );
    svc.mirrorCloudBoard(A, 'bar', body([order('o-d', [item('i-d')])]));

    const ids = (b: ReturnType<typeof board>) => b.orders.map((o) => o.orderId);
    expect(ids(board())).toEqual(['o-a']);
    expect(ids(board({ tenantId: 'tenant-b', locationId: 'loc-a' }))).toEqual(['o-b']);
    expect(ids(board({ tenantId: 'tenant-a', locationId: 'loc-b' }))).toEqual(['o-c']);
    expect(ids(board(A, 'bar'))).toEqual(['o-d']);
    // A location nobody mirrored sees nothing, not even a sync time.
    expect(board({ tenantId: 'tenant-a', locationId: 'loc-z' })).toMatchObject({
      orders: [],
      lastSyncedAt: null,
      mirrorEmpty: true,
    });
    // The same ids written under another tenant do not touch this tenant's copy.
    svc.mirrorCloudBoard({ tenantId: 'tenant-b', locationId: 'loc-a' }, 'grill', body([]));
    expect(ids(board())).toEqual(['o-a']);
    expect(svc.isMirroredItem(A, 'i-b')).toBe(false);
    expect(svc.isMirroredItem(A, 'i-a')).toBe(true);
  });

  it('a local row wins: the mirror never shows, overwrites or resurrects an item the gateway holds', () => {
    // A local item bumped to preparing (pending), and one already ready and past the board window.
    const seed = db.prepare(
      `INSERT INTO local_kds_items (tenant_id, item_id, location_id, local_order_id, station_id, status,
         local_revision, pending_sync, sent_at, ready_at, updated_at)
       VALUES ('tenant-a', ?, 'loc-a', 'lo1', 'grill', ?, 2, ?, ?, ?, ?)`
    );
    seed.run('li-prep', 'preparing', 1, at(-MIN), null, at(0));
    seed.run('li-old-ready', 'ready', 0, at(-HOUR), at(-HOUR), at(-HOUR));
    // The cloud still shows both as `sent` (it has not heard the bump), plus its own item.
    svc.mirrorCloudBoard(
      A,
      'grill',
      body([order('lo1', [item('li-prep'), item('li-old-ready'), item('cloud-only')])])
    );
    expect(svc.isMirroredItem(A, 'li-prep')).toBe(false);
    const rows = db
      .prepare('SELECT status, pending_sync FROM local_kds_items WHERE item_id = ?')
      .get('li-prep');
    expect(rows).toEqual({ status: 'preparing', pending_sync: 1 }); // untouched by the mirror
    const shown = board().orders.flatMap((o) => [...o.items, ...o.readyItems].map((i) => i.id));
    expect(shown).toEqual(['cloud-only']);
  });

  it('carries course and displayOrder and orders items by them, as the cloud board does', () => {
    const ready = (id: string, course: number, displayOrder: number) =>
      item(id, { status: 'ready', readyAt: at(-MIN), course, displayOrder });
    svc.mirrorCloudBoard(
      A,
      'grill',
      body([
        order(
          'o1',
          [
            item('late-course', { course: 2, displayOrder: 1, sentAt: at(-3 * MIN) }),
            item('c1-d5', { course: 1, displayOrder: 5, sentAt: at(-2 * MIN) }),
            item('c1-d2', { course: 1, displayOrder: 2, sentAt: at(-MIN) }),
          ],
          [ready('r-c2', 2, 0), ready('r-c1', 1, 9)]
        ),
      ])
    );
    const o = board().orders[0];
    expect(o.items.map((i) => i.id)).toEqual(['c1-d2', 'c1-d5', 'late-course']);
    expect(o.items[0]).toMatchObject({ course: 1, displayOrder: 2 });
    expect(o.readyItems.map((i) => i.id)).toEqual(['r-c1', 'r-c2']);
  });

  it('an item voided on the gateway is not shown from the mirror, even with no local kitchen row (adopted cloud item)', () => {
    // A cloud (QR) order adopted by the till: local_order_items carry the cloud's item ids, there is
    // no local_kds_items row, and the cloud board copy still lists the item until the void syncs.
    db.prepare(
      `INSERT INTO local_orders (id, tenant_id, location_id, business_date, local_sequence)
       VALUES ('o1', 'tenant-a', 'loc-a', '2026-12-22', 1)`
    ).run();
    const seed = db.prepare(
      `INSERT INTO local_order_items (id, local_order_id, product_name, quantity, unit_price_minor,
         line_total_minor, status) VALUES (?, 'o1', 'Jelo', 1, 100, 100, ?)`
    );
    seed.run('i-voided', 'voided');
    seed.run('i-live', 'sent');
    svc.mirrorCloudBoard(A, 'grill', body([order('o1', [item('i-voided'), item('i-live')])]));
    const shown = board().orders.flatMap((o) => [...o.items, ...o.readyItems].map((i) => i.id));
    expect(shown).toEqual(['i-live']);
  });

  describe('bounds', () => {
    it('a copy not refreshed for the age limit is not shown, and its rows are deleted by the next write of that location', () => {
      svc.mirrorCloudBoard(A, 'grill', body([order('o1', [item('i1')])]));
      nowMs = T0 + MIRROR_MAX_AGE_HOURS * HOUR - MIN;
      expect(board().orders).toHaveLength(1);
      nowMs = T0 + MIRROR_MAX_AGE_HOURS * HOUR + MIN;
      // The item's own age is within the board window here, so only the age of the COPY hides it.
      db.prepare('UPDATE kds_cloud_mirror_items SET sent_at = ?').run(
        at(MIRROR_MAX_AGE_HOURS * HOUR)
      );
      const b = board();
      expect(b.orders).toEqual([]);
      expect(b.lastSyncedAt).toBe(at(0)); // "not live since" stays honest
      expect(b.mirrorEmpty).toBe(false);

      svc.mirrorCloudBoard(
        A,
        'bar',
        body([order('o9', [item('i9', { sentAt: at(MIRROR_MAX_AGE_HOURS * HOUR) })])])
      );
      expect(db.prepare(`SELECT item_id FROM kds_cloud_mirror_items`).all()).toEqual([
        { item_id: 'i9' },
      ]);
      expect(count('kds_cloud_mirror_orders')).toBe(1);
    });

    it('an item sent long ago is kept while the cloud board still lists it (the board has no age cut)', () => {
      svc.mirrorCloudBoard(
        A,
        'grill',
        body([order('o1', [item('i-old', { sentAt: at(-13 * HOUR) }), item('i-new')])])
      );
      expect(count('kds_cloud_mirror_items')).toBe(2);
      expect(
        board()
          .orders[0].items.map((i) => i.id)
          .sort()
      ).toEqual(['i-new', 'i-old']);
    });

    it('a finished item is deleted once it is past the retention, and its empty order with it', () => {
      const ready = (id: string, readyAt: string) => item(id, { status: 'ready', readyAt });
      svc.mirrorCloudBoard(
        A,
        'grill',
        body([
          order('o-fin', [], [ready('i-fin', at(0))]),
          order('o-live', [item('i-live')], [ready('i-fresh', at(0))]),
        ])
      );
      expect(count('kds_cloud_mirror_items')).toBe(3);
      nowMs = T0 + (MIRROR_FINISHED_RETENTION_MINUTES + 1) * MIN;
      // The cloud (wrongly or slowly) still lists them: the write still bounds the table.
      svc.mirrorCloudBoard(
        A,
        'grill',
        body([
          order('o-fin', [], [ready('i-fin', at(0))]),
          order(
            'o-live',
            [item('i-live', { sentAt: at(nowMs - T0) })],
            [ready('i-fresh', at(nowMs - T0))]
          ),
        ])
      );
      expect(
        db.prepare(`SELECT item_id FROM kds_cloud_mirror_items ORDER BY item_id`).all()
      ).toEqual([{ item_id: 'i-fresh' }, { item_id: 'i-live' }]);
      expect(db.prepare(`SELECT order_id FROM kds_cloud_mirror_orders`).all()).toEqual([
        { order_id: 'o-live' },
      ]);
    });

    it('a ready item is hidden after the ready window even before it is deleted', () => {
      svc.mirrorCloudBoard(
        A,
        'grill',
        body([order('o1', [], [item('i1', { status: 'ready', readyAt: at(0) })])])
      );
      expect(board().orders[0].readyItems).toHaveLength(1);
      nowMs = T0 + 6 * MIN;
      expect(board().orders).toEqual([]);
    });

    it('one answer cannot grow the table past its cap', () => {
      const many = Array.from({ length: MIRROR_MAX_ORDERS_PER_BOARD + 50 }, (_, n) =>
        order(`o${n}`, [item(`i${n}`)])
      );
      svc.mirrorCloudBoard(A, 'grill', body(many));
      expect(count('kds_cloud_mirror_orders')).toBe(MIRROR_MAX_ORDERS_PER_BOARD);
      expect(count('kds_cloud_mirror_items')).toBe(MIRROR_MAX_ORDERS_PER_BOARD);
    });
  });

  it('forgetCloudBoard returns the screen to never mirrored', () => {
    svc.mirrorCloudBoard(A, 'grill', body([order('o1', [item('i1')])]));
    svc.mirrorCloudBoard(A, 'bar', body([order('o2', [item('i2')])]));
    svc.forgetCloudBoard(A, 'grill');
    expect(board()).toMatchObject({ orders: [], lastSyncedAt: null, mirrorEmpty: true });
    expect(board(A, 'bar').orders).toHaveLength(1);
  });
});

describe('cloud board mirror survives a restart of the gateway', () => {
  let dir: string;
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kds-mirror-'));
  });
  afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

  it('the same SQLite file, reopened by a new service, still has the orders and the sync time', () => {
    const file = path.join(dir, 'gateway.db');
    const first = new Database(file);
    runMigrations(first);
    new LocalKdsService(first, logger, { now: () => new Date(T0) }).mirrorCloudBoard(
      A,
      'grill',
      body([order('o1', [item('i1')])])
    );
    first.close();

    const second = new Database(file);
    runMigrations(second); // an upgrade-in-place on boot is a no-op
    const b = new LocalKdsService(second, logger, { now: () => new Date(T0 + MIN) }).board(A, {
      mirrorKey: 'grill',
    });
    expect(b.orders.map((o) => o.orderId)).toEqual(['o1']);
    expect(b.lastSyncedAt).toBe(at(0));
    second.close();
  });
});
