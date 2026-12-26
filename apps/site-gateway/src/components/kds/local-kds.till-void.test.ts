import Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { runMigrations } from '../../database/migrate.js';
import { LocalOrderService } from '../orders/local-order.service.js';
import { createKdsSyncHooks } from './kds-sync-hooks.js';
import { KDS_BUMP_EVENT_TYPE, LocalKdsService, type KdsScope } from './local-kds.service.js';

/**
 * A dish voided at the till while the cloud cannot be reached. The till's void only marks the
 * ORDER item voided (and queues the sync event); the kitchen's own row has to follow it, otherwise
 * the dish silently vanishes from the board and a cook who is already making it is told nothing.
 */

const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } as any;
const SCOPE: KdsScope = { tenantId: 'tenant-a', locationId: 'loc-a', deviceId: 'kds-1' };
const T0 = Date.parse('2026-12-22T10:00:00.000Z');
const VOID = { employeeAssertion: 'assertion', mayVoidPending: true, mayVoidSent: true };

describe('a dish voided at the till reaches the kitchen board', () => {
  let db: Database.Database;
  let clock: number;
  let orders: LocalOrderService;
  let kds: LocalKdsService;
  const now = () => new Date(clock);

  function order(id = 'order-1') {
    orders.createOrder({
      id,
      tenantId: 'tenant-a',
      locationId: 'loc-a',
      employeeId: 'emp-1',
      type: 'dine_in',
      currency: 'RSD',
      businessDate: '2026-12-22',
    });
    orders.addItem(id, {
      id: `${id}-grill`,
      productName: 'Pljeskavica',
      quantity: 1,
      unitPriceMinor: 50000,
      kitchenStation: 'grill',
    });
    orders.addItem(id, {
      id: `${id}-bar`,
      productName: 'Cedevita',
      quantity: 1,
      unitPriceMinor: 20000,
      kitchenStation: 'bar',
    });
  }
  const sent = (id = 'order-1') => {
    order(id);
    orders.sendToKitchen(id);
  };
  const items = (scope: Pick<KdsScope, 'tenantId' | 'locationId'> = SCOPE) =>
    kds
      // mirrorKey = the station key the cloud board copy was stored under, so a stale copy is read.
      .board(scope, { mirrorKey: 'grill' })
      .orders.flatMap((o) => [...o.items, ...o.readyItems])
      .map((i) => ({
        id: i.id,
        status: i.status,
        offBoard: (i as { offBoard?: boolean }).offBoard === true,
        reason: i.syncFailedReason,
      }));
  const kitchenRow = (itemId: string) =>
    db
      .prepare('SELECT status, cancelled_by, local_revision FROM local_kds_items WHERE item_id = ?')
      .get(itemId) as { status: string; cancelled_by: string | null; local_revision: number };

  beforeEach(() => {
    clock = T0;
    db = new Database(':memory:');
    runMigrations(db);
    orders = new LocalOrderService(db, logger, { now });
    kds = new LocalKdsService(db, logger, { now });
  });
  afterEach(() => db.close());

  it('a queued dish stays on the board, struck through, with its own reason', () => {
    sent();
    orders.voidItem('order-1', 'order-1-grill', VOID);

    // Same sent_at, so the board orders them by item id.
    expect(items()).toEqual([
      { id: 'order-1-bar', status: 'sent', offBoard: false, reason: null },
      {
        id: 'order-1-grill',
        status: 'cancelled',
        offBoard: true,
        reason: 'item_cancelled_at_till',
      },
    ]);
    expect(kitchenRow('order-1-grill')).toMatchObject({
      status: 'cancelled',
      cancelled_by: 'local',
    });
  });

  it("voidedItemIds lists this location's voided dishes only, not another tenant's or location's", () => {
    sent();
    orders.voidItem('order-1', 'order-1-grill', VOID);
    for (const [id, tenant, location] of [
      ['order-b', 'tenant-b', 'loc-a'],
      ['order-l', 'tenant-a', 'loc-b'],
    ] as const) {
      orders.createOrder({
        id,
        tenantId: tenant,
        locationId: location,
        employeeId: 'emp-1',
        type: 'dine_in',
        currency: 'RSD',
        businessDate: '2026-12-22',
      });
      orders.addItem(id, {
        id: `${id}-x`,
        productName: 'Tuđe jelo',
        quantity: 1,
        unitPriceMinor: 100,
        kitchenStation: 'grill',
      });
      orders.voidItem(id, `${id}-x`, VOID);
    }

    expect([...kds.voidedItemIds(SCOPE)]).toEqual(['order-1-grill']);
  });

  it('a dish the cook already started is flagged too, and cannot be bumped any more', () => {
    sent();
    kds.bump(SCOPE, 'order-1-grill', { orderId: 'order-1', toStatus: 'preparing' });
    orders.voidItem('order-1', 'order-1-grill', VOID);

    expect(items().find((i) => i.id === 'order-1-grill')).toMatchObject({
      status: 'cancelled',
      offBoard: true,
    });
    expect(kds.bump(SCOPE, 'order-1-grill', { orderId: 'order-1', toStatus: 'ready' })).toEqual({
      kind: 'cancelled',
      code: 'KDS_ITEM_CANCELLED',
    });
  });

  it('a dish already marked ready is flagged as well, not left in the ready list', () => {
    sent();
    kds.bump(SCOPE, 'order-1-grill', { orderId: 'order-1', toStatus: 'preparing' });
    kds.bump(SCOPE, 'order-1-grill', { orderId: 'order-1', toStatus: 'ready' });
    orders.voidItem('order-1', 'order-1-grill', VOID);

    const order1 = kds.board(SCOPE).orders.find((o) => o.orderId === 'order-1')!;
    expect(order1.readyItems.map((i) => i.id)).toEqual([]);
    expect(order1.items.find((i) => i.id === 'order-1-grill')).toMatchObject({
      status: 'cancelled',
    });
  });

  it('the held-items view (what the gateway adds to a cloud board) lists it', () => {
    sent();
    orders.voidItem('order-1', 'order-1-grill', VOID);
    const held = kds.heldOrders(SCOPE).flatMap((o) => o.items.map((i) => i.id));
    expect(held).toEqual(['order-1-grill']);
  });

  it('an item that was never sent has no kitchen row and nothing shows up', () => {
    order();
    orders.voidItem('order-1', 'order-1-grill', VOID);
    expect(db.prepare('SELECT COUNT(*) AS c FROM local_kds_items').get()).toEqual({ c: 0 });
    expect(items()).toEqual([]);
  });

  it('voiding twice changes the kitchen row once', () => {
    sent();
    orders.voidItem('order-1', 'order-1-grill', VOID);
    const first = kitchenRow('order-1-grill');
    orders.voidItem('order-1', 'order-1-grill', VOID);
    expect(kitchenRow('order-1-grill')).toEqual(first);
    expect(first.local_revision).toBe(2);
  });

  it('a kitchen row of another tenant with the same item id is not touched by the void', () => {
    sent();
    db.prepare(
      `INSERT INTO local_kds_items (tenant_id, item_id, location_id, local_order_id, station_id,
         status, local_revision, pending_sync, sent_at, updated_at)
       VALUES ('tenant-b', 'order-1-grill', 'loc-a', 'order-1', 'grill', 'queued', 1, 0, ?, ?)`
    ).run(new Date(T0).toISOString(), new Date(T0).toISOString());
    orders.voidItem('order-1', 'order-1-grill', VOID);
    expect(
      db
        .prepare(`SELECT status FROM local_kds_items WHERE tenant_id = 'tenant-b' AND item_id = ?`)
        .get('order-1-grill')
    ).toEqual({ status: 'queued' });
  });

  it('another tenant or another location sees nothing of it', () => {
    sent();
    orders.voidItem('order-1', 'order-1-grill', VOID);
    expect(items({ tenantId: 'tenant-b', locationId: 'loc-a' })).toEqual([]);
    expect(items({ tenantId: 'tenant-a', locationId: 'loc-b' })).toEqual([]);
  });

  it('the flag is held for 12 hours after the void, then the dish leaves the board', () => {
    sent();
    orders.voidItem('order-1', 'order-1-grill', VOID);
    clock = T0 + 12 * 3_600_000 - 60_000;
    expect(items().some((i) => i.id === 'order-1-grill')).toBe(true);
    clock = T0 + 12 * 3_600_000 + 60_000;
    expect(items().some((i) => i.id === 'order-1-grill')).toBe(false);
  });

  it('a void queues the sync event once and no kitchen bump for the cloud', () => {
    sent();
    kds.bump(SCOPE, 'order-1-grill', { orderId: 'order-1', toStatus: 'preparing' });
    const bumps = () =>
      db
        .prepare(`SELECT COUNT(*) AS c FROM outbox WHERE event_type = 'kds.item.bumped.offline'`)
        .get();
    const before = bumps();
    orders.voidItem('order-1', 'order-1-grill', VOID);
    expect(
      db
        .prepare(`SELECT COUNT(*) AS c FROM outbox WHERE event_type = 'order.item_voided.offline'`)
        .get()
    ).toEqual({ c: 1 });
    expect(bumps()).toEqual(before);
  });

  describe('when the cloud comes back', () => {
    const cloudItem = (id: string, status: string) => ({
      id,
      productName: 'Pljeskavica',
      variantName: null,
      quantity: 1,
      status,
      kitchenStation: 'grill',
      note: null,
      seatNumber: null,
      course: null,
      displayOrder: 1,
      sentAt: new Date(T0).toISOString(),
      elapsedSeconds: 5,
      slaState: 'ok',
      modifiers: [],
    });
    const cloudBoard = (itemsOfOrder: unknown[]) =>
      JSON.stringify({
        station: { id: 's', code: 'grill' },
        orders: [
          {
            orderId: 'order-1',
            orderNumber: 61,
            status: 'in_progress',
            type: 'dine_in',
            guestCount: 2,
            tableId: 't',
            tableName: 'Sto 3',
            areaName: null,
            note: null,
            openedAt: new Date(T0).toISOString(),
            items: itemsOfOrder,
            readyItems: [],
          },
        ],
      });
    const grillEntries = () => items().filter((i) => i.id === 'order-1-grill');

    it('a cloud board that still lists the voided dish as live does not bring it back or double it', () => {
      sent();
      orders.voidItem('order-1', 'order-1-grill', VOID);
      kds.mirrorCloudBoard(SCOPE, 'grill', cloudBoard([cloudItem('order-1-grill', 'sent')]));

      expect(grillEntries()).toEqual([
        {
          id: 'order-1-grill',
          status: 'cancelled',
          offBoard: true,
          reason: 'item_cancelled_at_till',
        },
      ]);
    });

    it('a cloud board that has applied the cancel (no longer lists it) leaves exactly one flagged entry', () => {
      sent();
      orders.voidItem('order-1', 'order-1-grill', VOID);
      kds.mirrorCloudBoard(SCOPE, 'grill', cloudBoard([]));
      expect(grillEntries()).toHaveLength(1);
      expect(grillEntries()[0]).toMatchObject({ status: 'cancelled', offBoard: true });
    });

    it.each(['preparing', 'ready', 'served', 'cancelled'])(
      'a cloud snapshot after the sync that says the dish is %s does not move the kitchen row',
      async (cloudStatus) => {
        sent();
        kds.bump(SCOPE, 'order-1-grill', { orderId: 'order-1', toStatus: 'preparing' });
        const eventId = (
          db.prepare(`SELECT id FROM kds_bump_log WHERE item_id = 'order-1-grill'`).get() as {
            id: string;
          }
        ).id;
        orders.voidItem('order-1', 'order-1-grill', VOID);
        // The cloud has answered the bump by now: only then may a snapshot touch the row at all, so
        // the status guard (not the pending flag) is what keeps the cancel in place.
        db.prepare(
          `UPDATE local_kds_items SET pending_sync = 0 WHERE item_id = 'order-1-grill'`
        ).run();
        const before = kitchenRow('order-1-grill');

        const hooks = createKdsSyncHooks({
          db,
          logger,
          cloudOrders: {
            snapshot: async () =>
              ({ items: [{ id: 'order-1-grill', status: cloudStatus }] }) as any,
          },
          now,
        });
        await hooks.onSnapshotRequired({
          eventId,
          eventType: KDS_BUMP_EVENT_TYPE,
          aggregateType: 'order',
          aggregateId: 'order-1',
          payload: null,
          status: '200',
          snapshotRequired: true,
          outcome: 'delivered',
        });

        expect(kitchenRow('order-1-grill')).toEqual(before);
        expect(grillEntries()).toEqual([
          {
            id: 'order-1-grill',
            status: 'cancelled',
            offBoard: true,
            reason: 'item_cancelled_at_till',
          },
        ]);
      }
    );
  });

  it('a dish the cloud had already cancelled keeps its own reason', () => {
    sent();
    // The cloud's snapshot sets cancelled_by = 'cloud'; the till void must not rewrite that row.
    db.prepare(
      `UPDATE local_kds_items SET status = 'cancelled', cancelled_by = 'cloud' WHERE item_id = 'order-1-grill'`
    ).run();
    orders.voidItem('order-1', 'order-1-grill', VOID);
    expect(kitchenRow('order-1-grill')).toMatchObject({ cancelled_by: 'cloud' });
  });
});
