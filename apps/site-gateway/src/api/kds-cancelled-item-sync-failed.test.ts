import Fastify, { type FastifyInstance } from 'fastify';
import Database from 'better-sqlite3';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { runMigrations } from '../database/migrate.js';
import {
  DeviceAuthService,
  generateDeviceCredential,
  registerDeviceAuth,
  sha256Hex,
} from '../core/device-auth.js';
import { LocalOrderService } from '../components/orders/local-order.service.js';
import { LocalKdsService } from '../components/kds/local-kds.service.js';
import { createKdsSyncHooks } from '../components/kds/kds-sync-hooks.js';
import { KdsSourceSelector } from '../components/kds/kds-source-selector.js';
import { OutboxWorker } from '../components/outbox-worker.js';
import { registerCloudProxy } from './cloud-proxy.js';

/**
 * An item the cloud CANCELLED while the gateway was offline: the kitchen tapped it, the cloud
 * refused the bump (item_cancelled), and the next cloud board no longer lists the item. The item
 * must stay on the board, flagged syncFailed with the cloud's code, never vanish silently.
 *
 * Real proxy, real SQLite, real OutboxWorker and real sync hooks; only the cloud is fake (an HTTP
 * server for the board, a stubbed fetch for POST /sync/events).
 */

const LAN_HOST = '192.168.1.50:3100';
const ORIGIN = `http://${LAN_HOST}`;
const BOARD = '/api/backend/kds/board?stationId=grill';
const logger = { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} } as any;
const MINE = { tenantId: 'tenant-a', locationId: 'loc-a' };

const ORDER = '11111111-1111-4111-8111-111111111111';
const ITEM_A = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const ITEM_B = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const T0 = Date.parse('2026-12-22T10:00:00.000Z');
const HOUR = 3_600_000;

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
const cloudOrder = (items: unknown[]) => ({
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
  readyItems: [],
});

describe('an item cancelled in the cloud whose bump was refused', () => {
  let db: Database.Database;
  let app: FastifyInstance;
  let server: http.Server;
  let cloudDown: boolean;
  let board: { orders: unknown[] };
  let clock: number;
  let kds: LocalKdsService;
  let selector: KdsSourceSelector;
  let screen: Record<string, string>;
  let snapshotItems: Array<{ id: string; status: string }>;
  let warns: Array<[unknown, string]>;
  let fetchMock: ReturnType<typeof vi.fn>;
  let answers: Map<string, () => Response>;

  function pair(id: string, type: string) {
    const credential = generateDeviceCredential();
    db.prepare(
      `INSERT INTO device (id, site_id, name, credential_hash, tenant_id, location_id, status, cloud_device_id, device_type)
       VALUES (?, 'site', ?, ?, 'tenant-a', 'loc-a', 'active', ?, ?)`
    ).run(id, id, sha256Hex(credential), `cloud-${id}`, type);
    return { 'x-device-id': id, 'x-device-credential': credential };
  }
  const get = () =>
    app.inject({ method: 'GET', url: BOARD, headers: { host: LAN_HOST, ...screen } });
  const bump = (itemId: string, toStatus: string, orderId = ORDER) =>
    app.inject({
      method: 'PATCH',
      url: `/api/backend/kds/items/${itemId}/bump`,
      headers: { host: LAN_HOST, origin: ORIGIN, ...screen },
      payload: { orderId, toStatus },
    });
  const bumpEvents = () =>
    db
      .prepare(`SELECT id FROM outbox WHERE event_type = 'kds.item.bumped.offline' ORDER BY rowid`)
      .all() as Array<{ id: string }>;

  const goOffline = () => {
    cloudDown = true;
    selector.report(false);
    selector.report(false);
    selector.shouldProbe();
  };
  const goOnline = () => {
    cloudDown = false;
    for (let i = 0; i < 3; i++) selector.report(true);
  };
  const answer = (eventId: string, body: unknown) =>
    answers.set(eventId, () => new Response(JSON.stringify({ eventId, ...(body as object) })));
  const work = async () => {
    const hooks = createKdsSyncHooks({
      db,
      logger,
      cloudOrders: { snapshot: async () => ({ items: snapshotItems }) } as any,
    });
    const w = new OutboxWorker(
      db,
      logger,
      {
        syncEndpointUrl: 'https://cloud.example/sync/events',
        random: () => 0,
        onSyncAnswer: hooks.onSyncAnswer,
        onSnapshotRequired: hooks.onSnapshotRequired,
        isFinalRejection: hooks.isFinalRejection,
      },
      fetchMock as any
    );
    await w.pollOnce();
    await w.replaySnapshotRequests();
  };
  /** Every item of every order the answer shows, from either lane, by id. */
  const shown = (res: { json: () => any }, id: string) =>
    (res.json().orders as any[])
      .flatMap((o) => [...o.items, ...o.readyItems])
      .find((i: any) => i.id === id);

  /** Cloud board lists A and B; the kitchen taps A; the cloud refuses it as item_cancelled. */
  async function refusedMirroredBump(to: 'preparing' | 'ready' = 'preparing') {
    board = { orders: [cloudOrder([cloudItem(ITEM_A), cloudItem(ITEM_B)])] };
    expect((await get()).headers['x-kds-source']).toBe('cloud');
    goOffline();
    expect((await bump(ITEM_A, to)).statusCode).toBe(202);
    const [ev] = bumpEvents();
    answer(ev.id, { status: 'rejected', reason: 'item_cancelled' });
    await work();
    return ev.id;
  }

  beforeEach(async () => {
    cloudDown = false;
    board = { orders: [] };
    clock = T0;
    snapshotItems = [];
    answers = new Map();
    fetchMock = vi.fn(async (_u: string, init: any) => {
      const id = JSON.parse(init.body).eventId as string;
      return (answers.get(id) ?? (() => new Response('{}', { status: 500 })))();
    });
    server = http.createServer((req, res) => {
      req.resume();
      req.on('end', () => {
        if (cloudDown) return void req.socket.destroy();
        res.setHeader('content-type', 'application/json');
        res.end(JSON.stringify({ station: { id: 'grill', code: 'grill' }, orders: board.orders }));
      });
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    const cloudUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

    db = new Database(':memory:');
    db.pragma('foreign_keys = ON');
    runMigrations(db);
    selector = new KdsSourceSelector({ now: () => 0, probeIntervalMs: 1e12 });
    kds = new LocalKdsService(db, logger, { now: () => new Date(clock) });
    screen = pair('kds-1', 'kds');

    warns = [];
    const testLog: any = {
      level: 'info',
      fatal() {},
      error() {},
      warn: (o: unknown, msg: string) => void warns.push([o, msg]),
      info() {},
      debug() {},
      trace() {},
      silent() {},
      child: () => testLog,
    };
    app = Fastify({ loggerInstance: testLog });
    registerDeviceAuth(app, new DeviceAuthService(db, logger), logger, {});
    await registerCloudProxy(app, {
      cloudApiUrl: cloudUrl,
      deviceId: 'gateway-1',
      deviceCredential: 'gateway-secret',
      localKds: {
        service: kds,
        getLicenceState: async () => ({ isLocked: false, reasonCode: 'OK' }),
        selectorFor: () => selector,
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

  describe('(b) a mirrored item: the next cloud board no longer lists it', () => {
    it('cloud back: the item is shown as an extra of its order, flagged with the cloud code', async () => {
      await refusedMirroredBump();
      board = { orders: [cloudOrder([cloudItem(ITEM_B)])] }; // the cloud cancelled A: not listed
      goOnline();
      const res = await get();
      expect(res.headers['x-kds-source']).toBe('cloud');
      expect(shown(res, ITEM_B)).toBeDefined();
      expect(shown(res, ITEM_B).syncFailed).toBeUndefined(); // the cloud's own item, untouched
      expect(shown(res, ITEM_A)).toMatchObject({
        status: 'cancelled', // never the stale copy's 'sent' (a live Start button)
        offBoard: true,
        syncFailed: true,
        syncFailedReason: 'item_cancelled',
      });
    });

    it('cloud down again: the local board still carries it, flagged', async () => {
      await refusedMirroredBump();
      board = { orders: [cloudOrder([cloudItem(ITEM_B)])] };
      goOnline();
      await get(); // mirrors the board WITHOUT item A
      goOffline();
      const res = await get();
      expect(res.headers['x-kds-source']).toBe('local');
      expect(shown(res, ITEM_A)).toMatchObject({
        syncFailed: true,
        syncFailedReason: 'item_cancelled',
      });
      expect(shown(res, ITEM_B)).toBeDefined();
    });

    it('the cloud board replaced the mirror BEFORE the refusal arrived: still kept', async () => {
      board = { orders: [cloudOrder([cloudItem(ITEM_A), cloudItem(ITEM_B)])] };
      await get();
      goOffline();
      await bump(ITEM_A, 'preparing');
      // The next board answer (item A already cancelled there) is copied while the bump waits.
      expect(
        kds.mirrorCloudBoard(
          MINE,
          'grill',
          JSON.stringify({ orders: [cloudOrder([cloudItem(ITEM_B)])] })
        )
      ).toBe(true);
      const [ev] = bumpEvents();
      // Off the cloud board and not answered yet: nothing to flag, so nothing is shown.
      expect(shown(await get(), ITEM_A)).toBeUndefined();
      answer(ev.id, { status: 'rejected', reason: 'item_cancelled' });
      await work();
      expect(shown(await get(), ITEM_A)).toMatchObject({
        offBoard: true,
        syncFailed: true,
        syncFailedReason: 'item_cancelled',
      });
    });

    it('every refusal reason keeps the item, with its own short code', async () => {
      await refusedMirroredBump();
      // (item_cancelled above); the others go through the same path
      for (const reason of ['no_kitchen_ticket', 'invalid_payload']) {
        const id = `cccccccc-cccc-4ccc-8ccc-cccccccc000${reason.length % 10}`;
        board = { orders: [cloudOrder([cloudItem(id)])] };
        goOnline();
        await get();
        goOffline();
        await bump(id, 'preparing');
        const ev = bumpEvents().at(-1)!;
        answer(ev.id, { status: 'rejected', reason });
        await work();
        board = { orders: [cloudOrder([cloudItem(ITEM_B)])] };
        goOnline();
        await get();
        goOffline();
        expect(shown(await get(), id)).toMatchObject({
          syncFailed: true,
          syncFailedReason: reason,
        });
      }
    });

    it('flagged even when the copy had meanwhile moved to the status that was tapped', async () => {
      await refusedMirroredBump(); // tapped preparing, refused
      board = { orders: [cloudOrder([cloudItem(ITEM_A, 'preparing'), cloudItem(ITEM_B)])] };
      goOnline();
      expect(shown(await get(), ITEM_A).syncFailed).toBeUndefined(); // the cloud has it: no flag
      board = { orders: [cloudOrder([cloudItem(ITEM_B)])] }; // then it is cancelled
      await get();
      goOffline();
      expect(shown(await get(), ITEM_A)).toMatchObject({
        status: 'cancelled',
        offBoard: true,
        syncFailed: true,
        syncFailedReason: 'item_cancelled',
      });
    });

    it('a refused READY tap is still shown after the ready window and the finished retention', async () => {
      await refusedMirroredBump('ready');
      clock += 20 * 60_000; // past the 15 min finished retention and the 5 min ready window
      board = { orders: [cloudOrder([cloudItem(ITEM_B)])] };
      goOnline();
      await get();
      goOffline();
      expect(shown(await get(), ITEM_A)).toMatchObject({
        syncFailed: true,
        syncFailedReason: 'item_cancelled',
      });
    });

    it('it is not bumpable as if it were live: no event is queued', async () => {
      await refusedMirroredBump();
      board = { orders: [cloudOrder([cloudItem(ITEM_B)])] };
      goOnline();
      await get();
      goOffline();
      const before = bumpEvents().length;
      const res = await bump(ITEM_A, 'ready');
      expect(res.statusCode).toBeGreaterThanOrEqual(400);
      expect(bumpEvents()).toHaveLength(before);
    });

    it('it is dropped after 12 hours (the retention bound)', async () => {
      await refusedMirroredBump();
      board = { orders: [cloudOrder([cloudItem(ITEM_B)])] };
      goOnline();
      await get(); // mirrors the board WITHOUT item A
      goOffline();
      expect(shown(await get(), ITEM_A)).toMatchObject({ syncFailed: true });
      clock += 13 * HOUR;
      goOnline();
      await get(); // a fresh board write after the bound
      goOffline();
      expect(shown(await get(), ITEM_A)).toBeUndefined();
    });

    it('the 12 h bound is exact: kept by a write at 11h59 after the tap, dropped by one at 12h01', async () => {
      await refusedMirroredBump(); // the tap is stamped T0
      board = { orders: [cloudOrder([cloudItem(ITEM_B)])] }; // the cloud cancelled A
      // A fresh board write at each instant: the copy itself expires after 12 h without one, which
      // would hide the item whatever the hold bound says.
      clock = T0 + 12 * HOUR - 60_000;
      goOnline();
      expect(shown(await get(), ITEM_A)).toMatchObject({ offBoard: true, syncFailed: true });
      goOffline();
      expect(shown(await get(), ITEM_A)).toMatchObject({ offBoard: true, syncFailed: true });
      clock = T0 + 12 * HOUR + 60_000;
      goOnline();
      expect(shown(await get(), ITEM_A)).toBeUndefined();
      goOffline();
      expect(shown(await get(), ITEM_A)).toBeUndefined();
    });

    it('the 12 h bound also holds on READ: the cloud stays down after the last board write', async () => {
      await refusedMirroredBump(); // tap at T0
      board = { orders: [cloudOrder([cloudItem(ITEM_B)])] }; // the cloud cancelled A
      clock = T0 + 6 * HOUR;
      goOnline();
      expect(shown(await get(), ITEM_A)).toMatchObject({ offBoard: true }); // last write, A kept
      goOffline();
      clock = T0 + 12 * HOUR + 60_000; // the copy (written at 6 h) is still fresh; the hold is over
      expect(shown(await get(), ITEM_A)).toBeUndefined();
      expect(shown(await get(), ITEM_B)).toBeDefined();
    });

    it('control: a bump the cloud ACCEPTED does not keep an item the board no longer lists', async () => {
      board = { orders: [cloudOrder([cloudItem(ITEM_A), cloudItem(ITEM_B)])] };
      await get();
      goOffline();
      await bump(ITEM_A, 'preparing');
      const [ev] = bumpEvents();
      answer(ev.id, { status: 'accepted' });
      await work();
      board = { orders: [cloudOrder([cloudItem(ITEM_B)])] };
      goOnline();
      const res = await get();
      expect(shown(res, ITEM_A)).toBeUndefined();
      goOffline();
      expect(shown(await get(), ITEM_A)).toBeUndefined();
    });

    it('a retap of a still-listed item clears the flag as before (a new bump replaces the latest)', async () => {
      await refusedMirroredBump();
      expect((await bump(ITEM_A, 'preparing')).statusCode).toBe(202);
      expect(shown(await get(), ITEM_A)).toMatchObject({ syncFailed: false, pendingSync: true });
    });
  });

  describe('(a) a local item: the cloud snapshot marks it cancelled', () => {
    const LOCAL_ORDER = 'order-1';
    const LOCAL_ITEM = 'order-1-grill';

    function sendLocalOrder() {
      const orders = new LocalOrderService(db, logger, { now: () => new Date(clock) });
      orders.createOrder({
        id: LOCAL_ORDER,
        tenantId: 'tenant-a',
        locationId: 'loc-a',
        employeeId: 'emp-1',
        type: 'dine_in',
        currency: 'RSD',
        businessDate: '2026-12-22',
      });
      orders.addItem(LOCAL_ORDER, {
        id: LOCAL_ITEM,
        productName: 'Pljeskavica',
        quantity: 1,
        unitPriceMinor: 50000,
        kitchenStation: 'grill',
      });
      orders.sendToKitchen(LOCAL_ORDER);
      // Only the kitchen bump is under test: the order events are not part of this.
      db.prepare(
        `UPDATE outbox SET processed_at = '2026-12-22T09:00:00.000Z'
         WHERE event_type <> 'kds.item.bumped.offline'`
      ).run();
    }

    async function refusedLocalBump() {
      sendLocalOrder();
      expect((await bump(LOCAL_ITEM, 'preparing', LOCAL_ORDER)).statusCode).toBe(202);
      const [ev] = bumpEvents();
      snapshotItems = [{ id: LOCAL_ITEM, status: 'cancelled' }];
      answer(ev.id, { status: 'rejected', reason: 'item_cancelled', snapshotRequired: true });
      await work();
    }

    it('the row is cancelled by the snapshot, yet the local board still shows it flagged', async () => {
      await refusedLocalBump();
      expect(
        (db.prepare(`SELECT status FROM local_kds_items WHERE item_id = ?`).get(LOCAL_ITEM) as any)
          .status
      ).toBe('cancelled');
      goOffline();
      const res = await get();
      expect(res.headers['x-kds-source']).toBe('local');
      expect(shown(res, LOCAL_ITEM)).toMatchObject({
        status: 'cancelled',
        offBoard: true,
        syncFailed: true,
        syncFailedReason: 'item_cancelled',
      });
    });

    it('cloud up (it lists nothing of the local order): shown as an extra order, flagged', async () => {
      await refusedLocalBump();
      board = { orders: [] };
      goOnline();
      const res = await get();
      expect(res.headers['x-kds-source']).toBe('cloud');
      expect(shown(res, LOCAL_ITEM)).toMatchObject({
        syncFailed: true,
        syncFailedReason: 'item_cancelled',
      });
    });

    it('it cannot be bumped again (409 cancelled) and leaves the board after 12 hours', async () => {
      await refusedLocalBump();
      const res = await bump(LOCAL_ITEM, 'ready', LOCAL_ORDER);
      expect(res.statusCode).toBe(409);
      expect(bumpEvents()).toHaveLength(1);
      goOffline();
      expect(shown(await get(), LOCAL_ITEM)).toMatchObject({ syncFailed: true });
      clock += 13 * HOUR;
      expect(shown(await get(), LOCAL_ITEM)).toBeUndefined();
    });

    it('the 12 h bound is exact: shown at 11h59 after the tap, gone at 12h01, cloud up or down', async () => {
      await refusedLocalBump(); // the tap is stamped T0
      board = { orders: [] }; // the cloud lists nothing of the local order
      clock = T0 + 12 * HOUR - 60_000;
      goOffline();
      expect(shown(await get(), LOCAL_ITEM)).toMatchObject({ offBoard: true, syncFailed: true });
      goOnline();
      const up = await get();
      expect(up.headers['x-kds-source']).toBe('cloud');
      expect(shown(up, LOCAL_ITEM)).toMatchObject({ offBoard: true, syncFailed: true });
      clock = T0 + 12 * HOUR + 60_000;
      expect(shown(await get(), LOCAL_ITEM)).toBeUndefined();
      goOffline();
      expect(shown(await get(), LOCAL_ITEM)).toBeUndefined();
    });

    it('control: an item the cloud cancelled WITHOUT any refused bump is not kept', async () => {
      sendLocalOrder();
      db.prepare(`UPDATE local_kds_items SET status = 'cancelled' WHERE item_id = ?`).run(
        LOCAL_ITEM
      );
      goOffline();
      expect(shown(await get(), LOCAL_ITEM)).toBeUndefined();
    });

    it('ignored (transition_not_allowed) on an item the snapshot cancelled: the reason says item_cancelled', async () => {
      sendLocalOrder();
      await bump(LOCAL_ITEM, 'preparing', LOCAL_ORDER);
      const [ev] = bumpEvents();
      snapshotItems = [{ id: LOCAL_ITEM, status: 'cancelled' }];
      answer(ev.id, {
        status: 'ignored',
        reason: 'transition_not_allowed',
        snapshotRequired: true,
      });
      await work();
      goOffline();
      expect(shown(await get(), LOCAL_ITEM)).toMatchObject({
        status: 'cancelled',
        offBoard: true,
        syncFailed: true,
        syncFailedReason: 'item_cancelled',
      });
    });
  });

  describe('the contract for kds-web (item fields on a held item)', () => {
    /** Mirrored item A tapped, refused with `body`, then dropped by the cloud board. */
    async function heldMirrored(to: 'preparing' | 'ready', body: Record<string, unknown>) {
      board = { orders: [cloudOrder([cloudItem(ITEM_A), cloudItem(ITEM_B)])] };
      await get();
      goOffline();
      await bump(ITEM_A, to);
      const [ev] = bumpEvents();
      answer(ev.id, body);
      await work();
      board = { orders: [cloudOrder([cloudItem(ITEM_B)])] };
      goOnline();
    }
    const orderOf = (res: { json: () => any }) =>
      (res.json().orders as any[]).find((o) => o.orderId === ORDER);

    it('a refused READY tap: inactive status and the flag, in items, never in readyItems', async () => {
      await heldMirrored('ready', { status: 'rejected', reason: 'item_cancelled' });
      const res = await get(); // cloud up: the overlay adds it
      const order = orderOf(res);
      expect(order.readyItems.map((i: any) => i.id)).toEqual([]);
      expect(order.items.find((i: any) => i.id === ITEM_A)).toMatchObject({
        status: 'cancelled',
        offBoard: true,
        syncFailed: true,
        syncFailedReason: 'item_cancelled',
        pendingSync: false,
      });
      goOffline();
      const local = orderOf(await get());
      expect(local.readyItems).toEqual([]);
      expect(local.items.find((i: any) => i.id === ITEM_A)).toMatchObject({
        status: 'cancelled',
        offBoard: true,
      });
    });

    it('ignored transition_not_allowed (a closed or cancelled order looks the same to the cloud)', async () => {
      await heldMirrored('preparing', {
        status: 'ignored',
        reason: 'transition_not_allowed',
        snapshotRequired: false,
      });
      expect(shown(await get(), ITEM_A)).toMatchObject({
        status: 'cancelled',
        offBoard: true,
        syncFailed: true,
        syncFailedReason: 'transition_not_allowed',
      });
    });

    it('a closed (ignored) and an unknown (order_not_found) order the cloud board dropped: an order of its own, up and down', async () => {
      const ITEM_C = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
      const ORDER_2 = '22222222-2222-4222-8222-222222222222';
      const liveOrder = { ...cloudOrder([cloudItem(ITEM_B)]), orderId: ORDER_2, orderNumber: 62 };
      board = { orders: [cloudOrder([cloudItem(ITEM_A), cloudItem(ITEM_C)]), liveOrder] };
      await get();
      goOffline();
      await bump(ITEM_A, 'preparing');
      await bump(ITEM_C, 'preparing');
      const [evA, evC] = bumpEvents();
      // The cloud's answer for a closed or cancelled order (kds-offline-sync.service.ts) ...
      answer(evA.id, {
        status: 'ignored',
        reason: 'transition_not_allowed',
        snapshotRequired: true,
      });
      // ... and for an order it does not know: final for a mirrored item, no retry.
      answer(evC.id, { status: 'rejected', reason: 'order_not_found', snapshotRequired: true });
      await work();
      board = { orders: [liveOrder] }; // the closed / unknown order is no longer listed
      goOnline();

      for (const source of ['cloud', 'local']) {
        if (source === 'local') goOffline();
        const res = await get();
        expect(res.headers['x-kds-source']).toBe(source);
        const host = (res.json().orders as any[]).find((o) => o.orderId === ORDER);
        expect(host.items.map((i: any) => [i.id, i.syncFailedReason])).toEqual([
          [ITEM_A, 'transition_not_allowed'],
          [ITEM_C, 'order_not_found'],
        ]);
        for (const i of host.items)
          expect(i).toMatchObject({ status: 'cancelled', offBoard: true, syncFailed: true });
        expect(host.readyItems).toEqual([]);
        expect(shown(res, ITEM_B).offBoard).toBeUndefined();
        // The same answer is the input of kds-web's contract test (Station.gatewayHeld.test.tsx).
        await expect(JSON.stringify(res.json(), null, 2) + '\n').toMatchFileSnapshot(
          `../../../kds-web/src/test/fixtures/gateway-held-board.${source}.json`
        );
      }
      // Final for both: nothing is sent again.
      const calls = fetchMock.mock.calls.length;
      await work();
      expect(fetchMock.mock.calls.length).toBe(calls);
    });

    it('a reason that is not one of the contract codes is "unknown", never raw text', async () => {
      await heldMirrored('preparing', { status: 'rejected', reason: 'Some {"json": "text"}' });
      expect(shown(await get(), ITEM_A)).toMatchObject({
        offBoard: true,
        syncFailedReason: 'unknown',
      });
    });

    it('a cloud item has no offBoard flag, and the item cannot be bumped: 409 KDS_ITEM_CANCELLED', async () => {
      await heldMirrored('preparing', { status: 'rejected', reason: 'item_cancelled' });
      expect(shown(await get(), ITEM_B).offBoard).toBeUndefined();
      const before = bumpEvents().length;
      for (const cloud of [true, false]) {
        if (!cloud) goOffline();
        await get();
        const res = await bump(ITEM_A, 'ready');
        expect(res.statusCode).toBe(409);
        expect(res.json()).toMatchObject({ code: 'KDS_ITEM_CANCELLED' });
      }
      expect(bumpEvents()).toHaveLength(before);
    });

    it('a heldOrders failure is logged (code, message, station) and the board still answers', async () => {
      board = { orders: [cloudOrder([cloudItem(ITEM_B)])] };
      vi.spyOn(kds, 'heldOrders').mockImplementation(() => {
        throw Object.assign(new Error('disk I/O error'), { code: 'SQLITE_IOERR' });
      });
      const res = await get();
      expect(res.statusCode).toBe(200);
      expect(shown(res, ITEM_B)).toBeDefined();
      const hit = warns.find(([, msg]) => /held/i.test(msg));
      expect(hit).toBeDefined();
      expect(hit![0]).toMatchObject({
        errCode: 'SQLITE_IOERR',
        errMessage: 'disk I/O error',
        station: 'grill',
      });
    });
  });
});
