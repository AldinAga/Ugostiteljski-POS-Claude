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
 * Offline bump of a MIRRORED cloud item (an item the gateway never sent: QR order, cloud till).
 * Real proxy, real SQLite, real OutboxWorker and real sync hooks; only the cloud is a fake (an HTTP
 * server for the board, a stubbed fetch for POST /sync/events).
 *
 * The payload validator below is a COPY of the cloud's own rules, because importing the Nest
 * service (apps/cloud-api/src/modules/sync/kds-offline-sync.service.ts) drags in drizzle and the
 * licence module: lines 16-17 (UUID_RE, ISO_UTC_RE) and 68-82 (applyBump's field checks). If the
 * cloud's rules change, this copy has to change with them.
 */

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const ISO_UTC_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?Z$/;
function cloudWouldAccept(payload: Record<string, unknown>): boolean {
  const { orderId, orderItemId, toStatus, occurredAt, baseRevision } = payload;
  return !(
    typeof orderId !== 'string' ||
    !UUID_RE.test(orderId) ||
    typeof orderItemId !== 'string' ||
    !UUID_RE.test(orderItemId) ||
    (toStatus !== 'preparing' && toStatus !== 'ready') ||
    typeof occurredAt !== 'string' ||
    !ISO_UTC_RE.test(occurredAt) ||
    Number.isNaN(Date.parse(occurredAt)) ||
    !Number.isInteger(baseRevision) ||
    (baseRevision as number) < 0
  );
}

const LAN_HOST = '192.168.1.50:3100';
const ORIGIN = `http://${LAN_HOST}`;
const BOARD = '/api/backend/kds/board?stationId=grill';
const BUMP_TYPE = 'kds.item.bumped.offline';
const logger = { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} } as any;

const ORDER = '11111111-1111-4111-8111-111111111111';
const ITEM_A = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const ITEM_B = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const NOW_ISO = '2026-12-22T10:00:00.000Z';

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

describe('offline bump of a mirrored cloud item', () => {
  let db: Database.Database;
  let app: FastifyInstance;
  let server: http.Server;
  let cloudUrl: string;
  let cloudDown: boolean;
  let board: { orders: unknown[] };
  let patches: number;
  let kds: LocalKdsService;
  let selector: KdsSourceSelector;
  let licence: { isLocked: boolean; reasonCode?: string; plainExpiry?: boolean };
  let screen: Record<string, string>;

  function pair(id: string, type: string, tenant = 'tenant-a', location = 'loc-a') {
    const credential = generateDeviceCredential();
    db.prepare(
      `INSERT INTO device (id, site_id, name, credential_hash, tenant_id, location_id, status, cloud_device_id, device_type)
       VALUES (?, 'site', ?, ?, ?, ?, 'active', ?, ?)`
    ).run(id, id, sha256Hex(credential), tenant, location, `cloud-${id}`, type);
    return { 'x-device-id': id, 'x-device-credential': credential };
  }

  const get = (url = BOARD, who = screen) =>
    app.inject({ method: 'GET', url, headers: { host: LAN_HOST, ...who } });
  const bump = (itemId: string, toStatus: string, orderId = ORDER, who = screen) =>
    app.inject({
      method: 'PATCH',
      url: `/api/backend/kds/items/${itemId}/bump`,
      headers: { host: LAN_HOST, origin: ORIGIN, ...who },
      payload: { orderId, toStatus },
    });
  const events = () =>
    db
      .prepare(
        `SELECT id, aggregate_id, event_type, payload FROM outbox ORDER BY created_at, rowid`
      )
      .all()
      .map((r: any) => ({ ...r, payload: JSON.parse(r.payload) })) as Array<{
      id: string;
      aggregate_id: string;
      event_type: string;
      payload: Record<string, any>;
    }>;

  /** The cloud answered once (so the board is mirrored), then it goes away: the local board. */
  async function goOffline() {
    board = { orders: [cloudOrder([cloudItem(ITEM_A), cloudItem(ITEM_B)])] };
    expect((await get()).headers['x-kds-source']).toBe('cloud');
    cloudDown = true;
    selector.report(false);
    selector.report(false);
    selector.shouldProbe(); // use up the one probe: no background request in these tests
  }
  const localItems = async () => {
    const res = await get();
    expect(res.headers['x-kds-source']).toBe('local');
    const order = res.json().orders.find((o: any) => o.orderId === ORDER);
    return [...order.items, ...order.readyItems] as any[];
  };
  const localItem = async (id: string) => (await localItems()).find((i) => i.id === id);

  beforeEach(async () => {
    cloudDown = false;
    patches = 0;
    board = { orders: [] };
    server = http.createServer((req, res) => {
      req.resume();
      req.on('end', () => {
        if (cloudDown) return void req.socket.destroy();
        res.setHeader('content-type', 'application/json');
        if (req.method === 'PATCH') {
          patches += 1;
          return void res.end('{"from":"cloud-bump"}');
        }
        res.end(JSON.stringify({ station: { id: 'grill', code: 'grill' }, orders: board.orders }));
      });
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    cloudUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

    db = new Database(':memory:');
    db.pragma('foreign_keys = ON');
    runMigrations(db);
    licence = { isLocked: false, reasonCode: 'OK' };
    selector = new KdsSourceSelector({ now: () => 0, probeIntervalMs: 1e12 });
    kds = new LocalKdsService(db, logger, { now: () => new Date(NOW_ISO) });
    screen = pair('kds-1', 'kds');

    app = Fastify();
    registerDeviceAuth(app, new DeviceAuthService(db, logger), logger, {});
    await registerCloudProxy(app, {
      cloudApiUrl: cloudUrl,
      deviceId: 'gateway-1',
      deviceCredential: 'gateway-secret',
      localKds: {
        service: kds,
        getLicenceState: async () => licence,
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

  describe('the bump itself', () => {
    it('queues exactly ONE event whose payload is what the cloud validates, and answers 202 not-yet-sent', async () => {
      await goOffline();
      const res = await bump(ITEM_A, 'preparing');
      expect(res.statusCode).toBe(202);
      expect(res.json()).toMatchObject({
        itemId: ITEM_A,
        orderId: ORDER,
        status: 'preparing',
        pendingSync: true,
        syncFailed: false,
        source: 'local',
      });

      const queued = events();
      expect(queued).toHaveLength(1);
      const [ev] = queued;
      expect(ev.event_type).toBe(BUMP_TYPE);
      // The cloud's order id (the board's orderId), so FIFO is per cloud order (contract section 3).
      expect(ev.aggregate_id).toBe(ORDER);
      expect(Object.keys(ev.payload).sort()).toEqual(
        ['baseRevision', 'occurredAt', 'orderId', 'orderItemId', 'toStatus'].sort()
      );
      expect(ev.payload).toEqual({
        orderId: ORDER,
        orderItemId: ITEM_A,
        toStatus: 'preparing',
        occurredAt: expect.stringMatching(ISO_UTC_RE),
        baseRevision: 0,
      });
      expect(typeof ev.payload.baseRevision).toBe('number');
      expect(cloudWouldAccept(ev.payload)).toBe(true);
      expect(ev.id).toMatch(UUID_RE); // the eventId the cloud dedupes on
      expect(patches).toBe(0); // nothing was forwarded to a dead cloud
    });

    it('the validator copy rejects what it must (it is not vacuous)', () => {
      const good = {
        orderId: ORDER,
        orderItemId: ITEM_A,
        toStatus: 'ready',
        occurredAt: NOW_ISO,
        baseRevision: 0,
      };
      expect(cloudWouldAccept(good)).toBe(true);
      expect(cloudWouldAccept({ ...good, orderItemId: 'qi-1' })).toBe(false);
      expect(cloudWouldAccept({ ...good, order_item_id: ITEM_A, orderItemId: undefined })).toBe(
        false
      );
      expect(cloudWouldAccept({ ...good, occurredAt: '2026-12-22T10:00:00+01:00' })).toBe(false);
      expect(cloudWouldAccept({ ...good, baseRevision: '0' })).toBe(false);
      expect(cloudWouldAccept({ ...good, toStatus: 'queued' })).toBe(false);
    });

    it('shows the new status on the local board at once, marked not-yet-sent', async () => {
      await goOffline();
      await bump(ITEM_A, 'preparing');
      expect(await localItem(ITEM_A)).toMatchObject({
        status: 'preparing',
        pendingSync: true,
        syncFailed: false,
        mirrored: true,
      });
      expect(await localItem(ITEM_B)).toMatchObject({ status: 'sent', pendingSync: false });
      expect((await get()).json().pendingSyncCount).toBe(1);
    });

    it('ready goes to the ready lane with the bump time', async () => {
      await goOffline();
      expect((await bump(ITEM_A, 'ready')).statusCode).toBe(202);
      const order = (await get()).json().orders.find((o: any) => o.orderId === ORDER);
      expect(order.items.map((i: any) => i.id)).toEqual([ITEM_B]);
      expect(order.readyItems[0]).toMatchObject({
        id: ITEM_A,
        status: 'ready',
        pendingSync: true,
        readyAt: NOW_ISO,
      });
    });

    it('a repeat tap is a no-op: no second event', async () => {
      await goOffline();
      await bump(ITEM_A, 'preparing');
      const again = await bump(ITEM_A, 'preparing');
      expect(again.statusCode).toBe(200);
      expect(again.json()).toMatchObject({ noop: true });
      expect(events()).toHaveLength(1);
    });

    it('every bump gets its own eventId; the second one carries the next base revision', async () => {
      await goOffline();
      await bump(ITEM_A, 'preparing');
      await bump(ITEM_A, 'ready');
      const [first, second] = events();
      expect(second.id).not.toBe(first.id);
      expect([first.payload.baseRevision, second.payload.baseRevision]).toEqual([0, 1]);
      expect(second.payload.toStatus).toBe('ready');
      expect(second.aggregate_id).toBe(ORDER);
    });

    it('a backward tap is refused (409) and queues nothing', async () => {
      await goOffline();
      await bump(ITEM_A, 'ready');
      const res = await bump(ITEM_A, 'preparing');
      expect(res.statusCode).toBe(409);
      expect(res.json()).toMatchObject({ code: 'KDS_TRANSITION_NOT_ALLOWED' });
      expect(events()).toHaveLength(1);
      expect(await localItem(ITEM_A)).toMatchObject({ status: 'ready' });
    });

    it('a status the cloud has no transition for is a 400, not a 503', async () => {
      await goOffline();
      for (const bad of ['queued', 'sent', 'cancelled', 'x']) {
        expect((await bump(ITEM_A, bad)).statusCode).toBe(400);
      }
      expect(events()).toHaveLength(0);
    });

    it('a tap on an item the mirror already shows as ready queues nothing', async () => {
      board = { orders: [cloudOrder([cloudItem(ITEM_A, 'ready')])] };
      await get();
      cloudDown = true;
      selector.report(false);
      selector.report(false);
      selector.shouldProbe();
      const res = await bump(ITEM_A, 'preparing');
      expect(res.statusCode).toBe(409);
      expect((await bump(ITEM_A, 'ready')).statusCode).toBe(200);
      expect(events()).toHaveLength(0);
    });
  });

  describe('scope: only a mirrored item of this tenant and location, under its own order', () => {
    it('another tenant cannot bump it', async () => {
      await goOffline();
      const other = pair('kds-b', 'kds', 'tenant-b');
      const res = await bump(ITEM_A, 'preparing', ORDER, other);
      expect(res.statusCode).toBeGreaterThanOrEqual(400);
      expect(events()).toHaveLength(0);
      expect(db.prepare('SELECT COUNT(*) AS c FROM kds_bump_log').get()).toEqual({ c: 0 });
    });

    it('another location of the same tenant cannot bump it', async () => {
      await goOffline();
      const other = pair('kds-c', 'kds', 'tenant-a', 'loc-b');
      const res = await bump(ITEM_A, 'preparing', ORDER, other);
      expect(res.statusCode).toBeGreaterThanOrEqual(400);
      expect(events()).toHaveLength(0);
    });

    it('the mirror of one tenant does not make an item of the other tenant bumpable', async () => {
      await goOffline();
      // tenant-b mirrors a board of its own, with a different item.
      const other = pair('kds-b', 'kds', 'tenant-b');
      db.prepare(
        `INSERT INTO kds_cloud_mirror_state (tenant_id, location_id, station_key, last_synced_at)
         VALUES ('tenant-b', 'loc-a', 'grill', ?)`
      ).run(NOW_ISO);
      expect((await bump(ITEM_B, 'preparing', ORDER, other)).statusCode).toBeGreaterThanOrEqual(
        400
      );
      expect(events()).toHaveLength(0);
    });

    it('the body order id must be the order the mirror holds the item under', async () => {
      await goOffline();
      const res = await bump(ITEM_A, 'preparing', '22222222-2222-4222-8222-222222222222');
      expect(res.statusCode).toBe(404);
      expect(events()).toHaveLength(0);
    });

    it('an item that is neither local nor mirrored is still refused, nothing queued', async () => {
      await goOffline();
      const res = await bump('cccccccc-cccc-4ccc-8ccc-cccccccccccc', 'preparing');
      expect(res.statusCode).toBeGreaterThanOrEqual(400);
      expect(res.json().code).not.toBe('KDS_MIRROR_BUMP_UNSUPPORTED');
      expect(events()).toHaveLength(0);
    });

    it('a copy older than the mirror age limit is not bumpable', async () => {
      await goOffline();
      db.prepare(
        `UPDATE kds_cloud_mirror_state SET last_synced_at = '2026-12-21T09:00:00.000Z'`
      ).run();
      expect((await bump(ITEM_A, 'preparing')).statusCode).toBeGreaterThanOrEqual(400);
      expect(events()).toHaveLength(0);
    });
  });

  describe('licence and who may bump keep their place', () => {
    it('a blocked licence refuses first: nothing queued', async () => {
      await goOffline();
      licence = { isLocked: true, reasonCode: 'ENTITLEMENT_MISSING' };
      const res = await bump(ITEM_A, 'preparing');
      expect(res.statusCode).toBe(402);
      licence = { isLocked: true, reasonCode: 'ENTITLEMENT_SUSPENDED' };
      expect((await bump(ITEM_A, 'preparing')).statusCode).toBe(423);
      expect(events()).toHaveLength(0);
    });

    it('a request that carries an employee session is not answered here', async () => {
      await goOffline();
      const res = await app.inject({
        method: 'PATCH',
        url: `/api/backend/kds/items/${ITEM_A}/bump`,
        headers: { host: LAN_HOST, origin: ORIGIN, ...screen, authorization: 'Bearer abc' },
        payload: { orderId: ORDER, toStatus: 'preparing' },
      });
      expect(res.statusCode).toBeGreaterThanOrEqual(500);
      expect(events()).toHaveLength(0);
    });

    it('a till (not a kitchen screen) cannot bump', async () => {
      await goOffline();
      const till = pair('pos-1', 'pos');
      expect((await bump(ITEM_A, 'preparing', ORDER, till)).statusCode).toBe(403);
      expect(events()).toHaveLength(0);
    });

    it('while the cloud answers, the bump still goes to the cloud and nothing is queued', async () => {
      board = { orders: [cloudOrder([cloudItem(ITEM_A)])] };
      await get();
      const res = await bump(ITEM_A, 'preparing');
      expect(res.statusCode).toBe(200);
      expect(res.json()).toEqual({ from: 'cloud-bump' });
      expect(patches).toBe(1);
      expect(events()).toHaveLength(0);
    });
  });

  describe('the queued bump survives the cloud board and the mirror refresh', () => {
    const staleBoard = () => ({ orders: [cloudOrder([cloudItem(ITEM_A), cloudItem(ITEM_B)])] });

    it('a fresh cloud board that still says "sent" is overlaid: preparing, not yet sent', async () => {
      await goOffline();
      await bump(ITEM_A, 'preparing');
      cloudDown = false;
      board = staleBoard();
      selector.report(true);
      selector.report(true);
      selector.report(true); // back on the cloud
      const res = await get();
      expect(res.headers['x-kds-source']).toBe('cloud');
      const order = res.json().orders[0];
      expect(order.items.find((i: any) => i.id === ITEM_A)).toMatchObject({
        status: 'preparing',
        pendingSync: true,
      });
      expect(order.items.find((i: any) => i.id === ITEM_B).status).toBe('sent');
    });

    it('a ready bump moves to the ready lane of the fresh cloud board', async () => {
      await goOffline();
      await bump(ITEM_A, 'ready');
      cloudDown = false;
      board = staleBoard();
      for (let i = 0; i < 3; i++) selector.report(true);
      const order = (await get()).json().orders[0];
      expect(order.readyItems[0]).toMatchObject({ id: ITEM_A, status: 'ready', pendingSync: true });
    });

    it('the mirror replaced by an older board answer does not erase it', async () => {
      await goOffline();
      await bump(ITEM_A, 'preparing');
      expect(
        kds.mirrorCloudBoard(
          { tenantId: 'tenant-a', locationId: 'loc-a' },
          'grill',
          JSON.stringify(staleBoard())
        )
      ).toBe(true);
      expect(await localItem(ITEM_A)).toMatchObject({ status: 'preparing', pendingSync: true });
    });

    it('once the cloud has the bump, a stale mirror does not jump back', async () => {
      await goOffline();
      await bump(ITEM_A, 'preparing');
      const [ev] = events();
      answer(ev.id, { status: 'accepted' });
      await work();
      expect(await localItem(ITEM_A)).toMatchObject({ status: 'preparing', pendingSync: false });
    });
  });

  /** The real worker and the real hooks, with a stubbed POST /sync/events. */
  let fetchMock: ReturnType<typeof vi.fn>;
  let answers: Map<string, () => Response>;
  const answer = (eventId: string, body: unknown, status = 200) =>
    answers.set(eventId, () => new Response(JSON.stringify(body), { status }));
  const work = async () => {
    const hooks = createKdsSyncHooks({
      db,
      logger,
      cloudOrders: { snapshot: async () => ({ items: [] }) } as any,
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
  beforeEach(() => {
    answers = new Map();
    fetchMock = vi.fn(async (_u: string, init: any) => {
      const id = JSON.parse(init.body).eventId as string;
      return (answers.get(id) ?? (() => new Response('{}', { status: 500 })))();
    });
  });
  const outboxRow = (id: string) => db.prepare('SELECT * FROM outbox WHERE id = ?').get(id) as any;

  describe('the overlay is scoped by tenant and location (read from kds_bump_log)', () => {
    const MINE = { tenantId: 'tenant-a', locationId: 'loc-a' };
    let n = 0;
    /** A bump log row written directly, so the scope under test is the only thing that varies. */
    const logRow = (tenant: string, location: string, syncResult: string | null, to = 'ready') =>
      db
        .prepare(
          `INSERT INTO kds_bump_log
             (id, tenant_id, location_id, device_id, order_id, item_id, from_status, to_status,
              base_revision, new_revision, dedupe_key, occurred_at, sync_result)
           VALUES (?, ?, ?, 'kds-x', ?, ?, 'queued', ?, 0, 1, ?, ?, ?)`
        )
        .run(`ev-${++n}`, tenant, location, ORDER, ITEM_A, to, `k-${n}`, NOW_ISO, syncResult);

    it('a control row of THIS tenant and location does show (the checks below are not vacuous)', () => {
      logRow('tenant-a', 'loc-a', null);
      expect(kds.pendingItems(MINE).map((p) => p.itemId)).toEqual([ITEM_A]);
      expect(kds.pendingSyncCount(MINE)).toBe(1);
    });

    it.each([
      ['another tenant, same location', 'tenant-b', 'loc-a'],
      ['same tenant, another location', 'tenant-a', 'loc-b'],
    ])('a pending bump of %s does not touch this board', async (_n, tenant, location) => {
      logRow(tenant, location, null);
      expect(kds.pendingItems(MINE)).toEqual([]);
      expect(kds.pendingSyncCount(MINE)).toBe(0);
      await goOffline();
      expect(await localItem(ITEM_A)).toMatchObject({ status: 'sent', pendingSync: false });
    });

    it.each([
      ['another tenant, same location', 'tenant-b', 'loc-a'],
      ['same tenant, another location', 'tenant-a', 'loc-b'],
    ])('a refused bump of %s does not flag this board', async (_n, tenant, location) => {
      logRow(tenant, location, 'rejected:item_cancelled');
      expect(kds.failedItems(MINE)).toEqual([]);
      await goOffline();
      expect(await localItem(ITEM_A)).toMatchObject({ syncFailed: false, syncFailedReason: null });
    });
  });

  describe('what the cloud answers (real worker, real hooks)', () => {
    it.each([
      ['accepted', { status: 'accepted' }],
      ['accepted already_applied', { status: 'accepted', reason: 'already_applied' }],
      ['accepted superseded', { status: 'accepted', reason: 'superseded', snapshotRequired: true }],
      ['accepted clock_skew', { status: 'accepted', reason: 'clock_skew' }],
      ['duplicate', { status: 'duplicate' }],
    ])('%s: done, shown as the cloud has it, not failed', async (_n, body) => {
      await goOffline();
      await bump(ITEM_A, 'preparing');
      const [ev] = events();
      answer(ev.id, { eventId: ev.id, ...body });
      await work();
      expect(outboxRow(ev.id).processed_at).not.toBeNull();
      expect(await localItem(ITEM_A)).toMatchObject({
        status: 'preparing',
        pendingSync: false,
        syncFailed: false,
        syncFailedReason: null,
      });
      expect((await get()).json().pendingSyncCount).toBe(0);
    });

    it.each([
      [
        'ignored',
        { status: 'ignored', reason: 'transition_not_allowed' },
        'transition_not_allowed',
      ],
      ['rejected', { status: 'rejected', reason: 'item_cancelled' }, 'item_cancelled'],
      ['rejected', { status: 'rejected', reason: 'order_not_found' }, 'order_not_found'],
      ['rejected', { status: 'rejected', reason: 'no_kitchen_ticket' }, 'no_kitchen_ticket'],
      ['rejected', { status: 'rejected', reason: 'invalid_payload' }, 'invalid_payload'],
    ])('%s %s: syncFailed with the code, never pending for ever', async (_n, body, code) => {
      await goOffline();
      await bump(ITEM_A, 'preparing');
      const [ev] = events();
      answer(ev.id, { eventId: ev.id, ...body });
      await work();
      expect(await localItem(ITEM_A)).toMatchObject({
        pendingSync: false,
        syncFailed: true,
        syncFailedReason: code,
        status: 'sent', // the cloud's own status is shown, with the failure flagged
      });
      expect((await get()).json().pendingSyncCount).toBe(0);
      // The row is settled: a second pass does not send it again.
      const calls = fetchMock.mock.calls.length;
      await work();
      expect(fetchMock.mock.calls.length).toBe(calls);
    });

    it('a failed bump can be tapped again: a NEW event, and the failure flag clears', async () => {
      await goOffline();
      await bump(ITEM_A, 'preparing');
      const [first] = events();
      answer(first.id, { eventId: first.id, status: 'rejected', reason: 'item_cancelled' });
      await work();
      expect((await localItem(ITEM_A)).syncFailed).toBe(true);
      const res = await bump(ITEM_A, 'preparing');
      expect(res.statusCode).toBe(202);
      expect(res.json()).toMatchObject({ syncFailed: false, syncFailedReason: null });
      const all = events();
      expect(all).toHaveLength(2);
      expect(all[1].id).not.toBe(first.id);
      expect(all[1].payload.baseRevision).toBe(1);
      expect(await localItem(ITEM_A)).toMatchObject({
        status: 'preparing',
        pendingSync: true,
        syncFailed: false,
      });
    });

    it('ignored WITH snapshotRequired (what the cloud sends for a cancelled order) stays syncFailed after the snapshot marker is appended', async () => {
      await goOffline();
      await bump(ITEM_A, 'preparing');
      const [ev] = events();
      // The cloud sets snapshotRequired for ignored (sync.service.ts:303-314), so the hook appends
      // ' | snapshot_applied:N' to sync_result once the snapshot has been read.
      answer(ev.id, {
        eventId: ev.id,
        status: 'ignored',
        reason: 'transition_not_allowed',
        snapshotRequired: true,
      });
      await work();
      const stored = db
        .prepare('SELECT sync_result AS r FROM kds_bump_log WHERE id = ?')
        .get(ev.id) as {
        r: string;
      };
      expect(stored.r).toMatch(/^delivered:transition_not_allowed \| snapshot_applied:\d+$/);
      expect(await localItem(ITEM_A)).toMatchObject({
        status: 'sent',
        pendingSync: false,
        syncFailed: true,
        syncFailedReason: 'transition_not_allowed',
      });
    });

    it('a failure shows on a fresh cloud board that still has the older status', async () => {
      await goOffline();
      await bump(ITEM_A, 'preparing');
      const [ev] = events();
      answer(ev.id, { eventId: ev.id, status: 'rejected', reason: 'no_kitchen_ticket' });
      await work();
      cloudDown = false;
      board = { orders: [cloudOrder([cloudItem(ITEM_A), cloudItem(ITEM_B)])] };
      for (let i = 0; i < 3; i++) selector.report(true);
      const item = (await get()).json().orders[0].items.find((i: any) => i.id === ITEM_A);
      expect(item).toMatchObject({
        status: 'sent',
        syncFailed: true,
        syncFailedReason: 'no_kitchen_ticket',
      });
    });

    it('a 503 (kitchen ticket not on the cloud yet) is retried: still queued, still not-yet-sent', async () => {
      await goOffline();
      await bump(ITEM_A, 'preparing');
      const [ev] = events();
      answer(ev.id, { statusCode: 503, message: 'kds_ticket_not_ready' }, 503);
      await work();
      const row = outboxRow(ev.id);
      expect(row.processed_at).toBeNull();
      expect(row.dead_lettered_at).toBeNull();
      expect(row.retry_count).toBe(1);
      expect(await localItem(ITEM_A)).toMatchObject({
        status: 'preparing',
        pendingSync: true,
        syncFailed: false,
      });
    });

    it.each([
      ['no_entitlement', { statusCode: 402, message: 'x', code: 'no_entitlement' }],
      [
        'licence_blocked',
        { statusCode: 402, message: 'x', code: 'licence_blocked', reason: 'suspended' },
      ],
    ])(
      'a licence 402 (%s) is HELD: not dead-lettered, not counted, still pending',
      async (_n, body) => {
        await goOffline();
        await bump(ITEM_A, 'preparing');
        const [ev] = events();
        for (let i = 0; i < 3; i++) {
          answer(ev.id, body, 402);
          await work();
          db.prepare(`UPDATE outbox SET next_attempt_at = '2000-01-01T00:00:00.000Z'`).run();
        }
        const row = outboxRow(ev.id);
        expect(row.processed_at).toBeNull();
        expect(row.dead_lettered_at).toBeNull();
        expect(row.rejection_count).toBe(0);
        expect(await localItem(ITEM_A)).toMatchObject({
          status: 'preparing',
          pendingSync: true,
          syncFailed: false,
        });
      }
    );

    it('order_not_found of a LOCAL item stays retryable (its order may not have arrived yet)', async () => {
      const orders = new LocalOrderService(db, logger, { now: () => new Date(NOW_ISO) });
      orders.createOrder({
        id: 'order-1',
        tenantId: 'tenant-a',
        locationId: 'loc-a',
        type: 'dine_in',
        currency: 'RSD',
        businessDate: '2026-12-22',
      });
      orders.addItem('order-1', {
        id: 'item-1',
        productName: 'Pljeskavica',
        quantity: 1,
        unitPriceMinor: 50000,
        kitchenStation: 'grill',
      });
      orders.sendToKitchen('order-1');
      db.prepare(`DELETE FROM outbox WHERE event_type <> ?`).run(BUMP_TYPE);
      expect(
        (
          await app.inject({
            method: 'PATCH',
            url: '/api/backend/kds/items/item-1/bump',
            headers: { host: LAN_HOST, origin: ORIGIN, ...screen },
            payload: { orderId: 'order-1', toStatus: 'preparing' },
          })
        ).statusCode
      ).toBe(202);
      const [ev] = events();
      answer(ev.id, { eventId: ev.id, status: 'rejected', reason: 'order_not_found' });
      await work();
      const row = outboxRow(ev.id);
      expect(row.processed_at).toBeNull();
      expect(row.retry_count).toBe(1);
      expect(db.prepare(`SELECT pending_sync FROM local_kds_items`).get()).toEqual({
        pending_sync: 1,
      });
    });
  });
});
