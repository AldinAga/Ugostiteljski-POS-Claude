import Fastify, { type FastifyInstance } from 'fastify';
import Database from 'better-sqlite3';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { runMigrations } from '../database/migrate.js';
import {
  DeviceAuthService,
  generateDeviceCredential,
  registerDeviceAuth,
  sha256Hex,
} from '../core/device-auth.js';
import { LocalOrderService } from '../components/orders/local-order.service.js';
import { LocalKdsService } from '../components/kds/local-kds.service.js';
import { KdsSourceSelector } from '../components/kds/kds-source-selector.js';
import { registerCloudProxy } from './cloud-proxy.js';

/**
 * A dish voided at the till while the cloud has NOT heard about it yet (the void is still in the
 * outbox, or was dead-lettered), with the cloud reachable again: the cloud's board still lists the
 * dish as live. The till's word wins on the kitchen screen: one struck-through copy, never a live
 * one next to it and never a ready dish dragged back to "sent".
 *
 * Real proxy and SQLite through GET /api/backend/kds/board; only the cloud board is fake.
 */

const LAN_HOST = '192.168.1.50:3100';
const BOARD = '/api/backend/kds/board?stationId=grill';
const logger = { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} } as any;
const ORDER = '11111111-1111-4111-8111-111111111111';
const ITEM_A = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const ITEM_B = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const T0 = Date.parse('2026-12-22T10:00:00.000Z');
const HOUR = 3_600_000;
const VOID = { employeeAssertion: 'assertion', mayVoidPending: true, mayVoidSent: true };
const SCOPE = { tenantId: 'tenant-a', locationId: 'loc-a', deviceId: 'kds-1' };

const cloudItem = (id: string, status = 'sent') => ({
  id,
  productName: `Jelo ${id.slice(0, 4)}`,
  variantName: null,
  quantity: 1,
  status,
  kitchenStation: 'grill',
  note: null,
  seatNumber: null,
  course: null,
  displayOrder: 1,
  sentAt: '2026-12-22T09:55:00.000Z',
  modifiers: [],
});
const cloudOrder = (items: unknown[], readyItems: unknown[] = []) => ({
  orderId: ORDER,
  orderNumber: 61,
  status: 'in_progress',
  type: 'dine_in',
  guestCount: 2,
  tableId: 'table-61',
  tableName: 'Sto 61',
  areaName: 'Basta',
  note: null,
  openedAt: '2026-12-22T09:55:00.000Z',
  items,
  readyItems,
});

describe('a dish voided at the till, the cloud board still lists it', () => {
  let db: Database.Database;
  let app: FastifyInstance;
  let server: http.Server;
  let board: { orders: unknown[] };
  let clock: number;
  let orders: LocalOrderService;
  let kds: LocalKdsService;
  let screen: Record<string, string>;
  const now = () => new Date(clock);

  const get = async () =>
    app.inject({ method: 'GET', url: BOARD, headers: { host: LAN_HOST, ...screen } });
  /** Every copy of an item, from either list of any order. */
  const copies = (res: { json: () => any }, id: string) =>
    (res.json().orders as any[])
      .flatMap((o) => [
        ...o.items.map((i: any) => ({ ...i, list: 'items' })),
        ...o.readyItems.map((i: any) => ({ ...i, list: 'readyItems' })),
      ])
      .filter((i: any) => i.id === id);

  function sentOrder() {
    orders.createOrder({
      id: ORDER,
      tenantId: 'tenant-a',
      locationId: 'loc-a',
      employeeId: 'emp-1',
      type: 'dine_in',
      currency: 'RSD',
      businessDate: '2026-12-22',
    });
    for (const id of [ITEM_A, ITEM_B]) {
      orders.addItem(ORDER, {
        id,
        productName: `Jelo ${id.slice(0, 4)}`,
        quantity: 1,
        unitPriceMinor: 10000,
        kitchenStation: 'grill',
      });
    }
    orders.sendToKitchen(ORDER);
  }

  beforeEach(async () => {
    board = { orders: [] };
    clock = T0;
    server = http.createServer((req, res) => {
      req.resume();
      req.on('end', () => {
        res.setHeader('content-type', 'application/json');
        res.end(JSON.stringify({ station: { id: 'grill', code: 'grill' }, orders: board.orders }));
      });
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    const cloudUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

    db = new Database(':memory:');
    db.pragma('foreign_keys = ON');
    runMigrations(db);
    const credential = generateDeviceCredential();
    db.prepare(
      `INSERT INTO device (id, site_id, name, credential_hash, tenant_id, location_id, status, cloud_device_id, device_type)
       VALUES ('kds-1', 'site', 'kds-1', ?, 'tenant-a', 'loc-a', 'active', 'cloud-kds-1', 'kds')`
    ).run(sha256Hex(credential));
    screen = { 'x-device-id': 'kds-1', 'x-device-credential': credential };
    orders = new LocalOrderService(db, logger, { now });
    kds = new LocalKdsService(db, logger, { now });

    app = Fastify();
    registerDeviceAuth(app, new DeviceAuthService(db, logger), logger, {});
    await registerCloudProxy(app, {
      cloudApiUrl: cloudUrl,
      deviceId: 'gateway-1',
      deviceCredential: 'gateway-secret',
      localKds: {
        service: kds,
        getLicenceState: async () => ({ isLocked: false, reasonCode: 'OK' }),
        selectorFor: () => new KdsSourceSelector({ now: () => 0, probeIntervalMs: 1e12 }),
      },
    });
    await app.ready();
  });

  afterEach(async () => {
    await app.close();
    server.closeAllConnections();
    await new Promise<void>((r) => server.close(() => r()));
    db.close();
  });

  it('the live cloud copy is replaced by one struck-through copy, its neighbour is untouched', async () => {
    sentOrder();
    orders.voidItem(ORDER, ITEM_A, VOID);
    board = { orders: [cloudOrder([cloudItem(ITEM_A), cloudItem(ITEM_B)])] };

    const res = await get();
    expect(res.headers['x-kds-source']).toBe('cloud');
    expect(copies(res, ITEM_A)).toHaveLength(1);
    expect(copies(res, ITEM_A)[0]).toMatchObject({
      status: 'cancelled',
      offBoard: true,
      syncFailed: true,
      syncFailedReason: 'item_cancelled_at_till',
    });
    expect(copies(res, ITEM_B)).toHaveLength(1);
    expect(copies(res, ITEM_B)[0]).toMatchObject({ status: 'sent', list: 'items' });
  });

  it.each(['preparing', 'ready'] as const)(
    'a cloud copy at %s does not survive, and a ready one is not dragged back to sent',
    async (cloudStatus) => {
      sentOrder();
      orders.voidItem(ORDER, ITEM_A, VOID);
      board = {
        orders: [
          cloudStatus === 'ready'
            ? cloudOrder([cloudItem(ITEM_B)], [cloudItem(ITEM_A, 'ready')])
            : cloudOrder([cloudItem(ITEM_A, 'preparing'), cloudItem(ITEM_B)]),
        ],
      };
      const copiesOfA = copies(await get(), ITEM_A);
      expect(copiesOfA).toHaveLength(1);
      expect(copiesOfA[0]).toMatchObject({ status: 'cancelled', offBoard: true });
    }
  );

  describe('an order taken over from the cloud (adoptFromCloud), no kitchen row of its own', () => {
    const ITEM_C = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
    const snapshotItem = (id: string, status: string) => ({
      id,
      productId: null,
      productName: `Jelo ${id.slice(0, 4)}`,
      quantity: 1,
      unitPriceMinor: 10000,
      lineTotalMinor: 10000,
      status,
      note: null,
      modifiers: [],
    });
    const adopt = (items: Array<ReturnType<typeof snapshotItem>>) =>
      orders.adoptFromCloud(
        {
          id: ORDER,
          status: 'in_progress',
          locationId: 'loc-a',
          tableId: 'table-61',
          areaId: null,
          currency: 'RSD',
          businessDate: '2026-12-22',
          totalMinor: items.length * 10000,
          paidMinor: 0,
          adoptedByDeviceId: null,
          version: 'v1',
          items,
          payments: [],
        },
        { tenantId: 'tenant-a', locationId: 'loc-a' }
      );
    const kitchenRows = () =>
      db.prepare(`SELECT item_id, station_id, ready_at, status FROM local_kds_items`).all();

    it('the void shows once on the card the kitchen knows: number, table, age, station', async () => {
      // The screen polls the cloud board first, so the gateway holds a copy of it.
      board = { orders: [cloudOrder([cloudItem(ITEM_A), cloudItem(ITEM_B)])] };
      await get();
      adopt([snapshotItem(ITEM_A, 'in_progress'), snapshotItem(ITEM_B, 'in_progress')]);
      expect(kitchenRows()).toEqual([]); // adoption never ran sendToKitchen
      clock = T0 + 2 * 60_000;
      orders.voidItem(ORDER, ITEM_A, VOID);

      const res = await get(); // the cloud still lists A: it has not heard of the void
      const card = (res.json().orders as any[]).find((o) => o.orderId === ORDER);
      expect(copies(res, ITEM_A)).toHaveLength(1);
      expect(copies(res, ITEM_A)[0]).toMatchObject({
        status: 'cancelled',
        offBoard: true,
        syncFailedReason: 'item_cancelled_at_till',
        kitchenStation: 'grill',
      });
      expect(kitchenRows()).toMatchObject([{ item_id: ITEM_A, station_id: 'grill' }]);
      // Not "L-1" and a clock from zero: the cloud's own number, table and age.
      expect(card).toMatchObject({ orderNumber: 61, tableName: 'Sto 61' });
    });

    it('the same card when the cloud is gone: the local board shows it with the cloud number', async () => {
      board = { orders: [cloudOrder([cloudItem(ITEM_A), cloudItem(ITEM_B)])] };
      await get();
      adopt([snapshotItem(ITEM_A, 'in_progress'), snapshotItem(ITEM_B, 'in_progress')]);
      orders.voidItem(ORDER, ITEM_A, VOID);
      const local = kds
        .board(SCOPE, { mirrorKey: 'grill' })
        .orders.find((o) => o.orderId === ORDER)!;
      expect(local.orderNumber).toBe(61);
      expect(local).toMatchObject({ localOnly: false, orderNumberPending: false });
      expect(local.elapsedSeconds).toBeGreaterThan(5 * 60 - 1);
      expect(local.items.map((i) => [i.id, i.status])).toEqual(
        expect.arrayContaining([[ITEM_A, 'cancelled']])
      );
    });

    it('a dish served long ago stays off the board after a late void', async () => {
      const readyAt = new Date(T0 - 60_000).toISOString();
      board = {
        orders: [cloudOrder([cloudItem(ITEM_B)], [{ ...cloudItem(ITEM_C, 'ready'), readyAt }])],
      };
      await get();
      adopt([
        snapshotItem(ITEM_B, 'in_progress'),
        snapshotItem(ITEM_C, 'served'), // adoption folds served into sent and keeps no time
      ]);
      clock = T0 + 3 * HOUR;
      orders.voidItem(ORDER, ITEM_C, VOID);
      board = { orders: [cloudOrder([cloudItem(ITEM_B)])] };

      expect(copies(await get(), ITEM_C)).toEqual([]);
      expect(kitchenRows()).toMatchObject([{ item_id: ITEM_C, ready_at: readyAt }]);
    });

    it('no screen ever showed the dish to this gateway: nothing to cancel, no row is invented', async () => {
      adopt([snapshotItem(ITEM_A, 'in_progress'), snapshotItem(ITEM_B, 'in_progress')]);
      orders.voidItem(ORDER, ITEM_A, VOID);
      expect(kitchenRows()).toEqual([]);
    });

    it('...but the cloud board, which still lists that dish live, loses it: the till voided it', async () => {
      adopt([snapshotItem(ITEM_A, 'in_progress'), snapshotItem(ITEM_B, 'in_progress')]);
      orders.voidItem(ORDER, ITEM_A, VOID);
      board = { orders: [cloudOrder([cloudItem(ITEM_A), cloudItem(ITEM_B)])] };

      const res = await get();
      expect(copies(res, ITEM_A)).toEqual([]);
      expect(copies(res, ITEM_B)).toHaveLength(1);
    });

    it('an order whose only dish the till voided is not left as a card with nothing under it', async () => {
      adopt([snapshotItem(ITEM_A, 'in_progress')]);
      orders.voidItem(ORDER, ITEM_A, VOID);
      board = { orders: [cloudOrder([cloudItem(ITEM_A)])] }; // the cloud has not heard of the void

      const res = await get();
      expect((res.json().orders as any[]).map((o) => o.orderId)).not.toContain(ORDER);
    });

    it('...but an order the cloud itself sent without a dish is passed on as it came', async () => {
      adopt([snapshotItem(ITEM_A, 'in_progress'), snapshotItem(ITEM_B, 'in_progress')]);
      orders.voidItem(ORDER, ITEM_A, VOID);
      board = {
        orders: [cloudOrder([cloudItem(ITEM_B)]), { ...cloudOrder([]), orderId: 'empty-1' }],
      };

      const res = await get();
      const ids = (res.json().orders as any[]).map((o) => o.orderId);
      expect(ids).toEqual(expect.arrayContaining([ORDER, 'empty-1']));
    });

    it('a dish the kitchen finished offline stays off the board after a late void', async () => {
      board = { orders: [cloudOrder([cloudItem(ITEM_A), cloudItem(ITEM_B)])] };
      await get(); // the copy says "sent"
      adopt([snapshotItem(ITEM_A, 'in_progress'), snapshotItem(ITEM_B, 'in_progress')]);
      expect(kds.bumpMirrored(SCOPE, ITEM_A, { orderId: ORDER, toStatus: 'ready' }).kind).toBe(
        'accepted'
      );
      clock = T0 + 3 * HOUR; // long off the ready window
      orders.voidItem(ORDER, ITEM_A, VOID);

      // The cancelled row must carry the time the kitchen made it ready (from the bump log), not
      // the copy's stale "sent", or the late void drags a finished dish back onto the board.
      expect(kitchenRows()).toMatchObject([{ item_id: ITEM_A, status: 'cancelled' }]);
      expect((kitchenRows()[0] as { ready_at: string | null }).ready_at).not.toBeNull();
      board = { orders: [cloudOrder([cloudItem(ITEM_B)])] };
      expect(copies(await get(), ITEM_A)).toEqual([]);
      expect(
        kds
          .board(SCOPE, { mirrorKey: 'grill' })
          .orders.flatMap((o) => [...o.items, ...o.readyItems])
      ).not.toEqual(expect.arrayContaining([expect.objectContaining({ id: ITEM_A })]));
    });

    it("another tenant's bump of the same item id and location id does not make this dish look finished", async () => {
      board = { orders: [cloudOrder([cloudItem(ITEM_A), cloudItem(ITEM_B)])] };
      await get();
      adopt([snapshotItem(ITEM_A, 'in_progress'), snapshotItem(ITEM_B, 'in_progress')]);
      db.prepare(
        `INSERT INTO kds_bump_log
           (id, tenant_id, location_id, device_id, order_id, item_id, from_status, to_status,
            base_revision, new_revision, dedupe_key, occurred_at)
         VALUES ('b-t', 'tenant-OTHER', 'loc-a', 'kds-9', ?, ?, 'queued', 'ready', 0, 1, 'k-t', ?)`
      ).run(ORDER, ITEM_A, new Date(T0).toISOString());
      orders.voidItem(ORDER, ITEM_A, VOID);
      expect((kitchenRows()[0] as { ready_at: string | null }).ready_at).toBeNull();
    });

    it('a ready tap the cloud already took does not count: it may have been recalled there since', async () => {
      board = { orders: [cloudOrder([cloudItem(ITEM_A), cloudItem(ITEM_B)])] };
      await get(); // the copy says "sent"
      adopt([snapshotItem(ITEM_A, 'in_progress'), snapshotItem(ITEM_B, 'in_progress')]);
      expect(kds.bumpMirrored(SCOPE, ITEM_A, { orderId: ORDER, toStatus: 'ready' }).kind).toBe(
        'accepted'
      );
      // The cloud took the tap; the kitchen then recalled the dish there (never logged here).
      db.prepare(`UPDATE kds_bump_log SET sync_result = 'applied' WHERE item_id = ?`).run(ITEM_A);
      orders.voidItem(ORDER, ITEM_A, VOID);
      expect((kitchenRows()[0] as { ready_at: string | null }).ready_at).toBeNull();
    });

    it('a ready tap the cloud has only held (licence) still counts as the time the dish was ready', async () => {
      board = { orders: [cloudOrder([cloudItem(ITEM_A), cloudItem(ITEM_B)])] };
      await get();
      adopt([snapshotItem(ITEM_A, 'in_progress'), snapshotItem(ITEM_B, 'in_progress')]);
      expect(kds.bumpMirrored(SCOPE, ITEM_A, { orderId: ORDER, toStatus: 'ready' }).kind).toBe(
        'accepted'
      );
      db.prepare(`UPDATE kds_bump_log SET sync_result = 'held:licence' WHERE item_id = ?`).run(
        ITEM_A
      );
      orders.voidItem(ORDER, ITEM_A, VOID);
      expect((kitchenRows()[0] as { ready_at: string | null }).ready_at).not.toBeNull();
    });

    it("another location's bump of the same item id does not make this dish look finished", async () => {
      board = { orders: [cloudOrder([cloudItem(ITEM_A), cloudItem(ITEM_B)])] };
      await get();
      adopt([snapshotItem(ITEM_A, 'in_progress'), snapshotItem(ITEM_B, 'in_progress')]);
      db.prepare(
        `INSERT INTO kds_bump_log
           (id, tenant_id, location_id, device_id, order_id, item_id, from_status, to_status,
            base_revision, new_revision, dedupe_key, occurred_at)
         VALUES ('b-x', 'tenant-a', 'loc-OTHER', 'kds-9', ?, ?, 'queued', 'ready', 0, 1, 'k-x', ?)`
      ).run(ORDER, ITEM_A, new Date(T0).toISOString());
      orders.voidItem(ORDER, ITEM_A, VOID);
      expect((kitchenRows()[0] as { ready_at: string | null }).ready_at).toBeNull();
    });
  });

  it('a void the cloud has not heard of for more than the hold time still wins over its live copy', async () => {
    sentOrder();
    orders.voidItem(ORDER, ITEM_A, VOID);
    clock = T0 + 13 * HOUR; // the struck-through copy is no longer held
    board = { orders: [cloudOrder([cloudItem(ITEM_A), cloudItem(ITEM_B)])] };

    const res = await get();
    expect(copies(res, ITEM_A)).toEqual([]);
    expect(copies(res, ITEM_B)).toHaveLength(1);
  });

  it('a dish that was ready long ago does not come back for 12 hours after a late void', async () => {
    sentOrder();
    kds.bump(SCOPE, ITEM_A, { orderId: ORDER, toStatus: 'preparing' });
    kds.bump(SCOPE, ITEM_A, { orderId: ORDER, toStatus: 'ready' });
    clock = T0 + 3 * HOUR; // long off the ready window
    orders.voidItem(ORDER, ITEM_A, VOID);
    board = { orders: [cloudOrder([cloudItem(ITEM_B)])] };

    expect(copies(await get(), ITEM_A)).toEqual([]);
  });
});
