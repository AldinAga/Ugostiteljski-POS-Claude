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
import { LocalKdsService } from '../components/kds/local-kds.service.js';
import { KdsSourceSelector } from '../components/kds/kds-source-selector.js';
import { readCloudExpo, writeCloudExpo } from '../components/kds/kds-cloud-mirror.js';
import { registerCloudProxy } from './cloud-proxy.js';

/**
 * The expo view while the cloud is away (T-037 step 2): GET /kds/expo is the cloud's answer while it
 * answers, and the gateway's own view (same shape) when it does not. Real proxy, real device auth,
 * real SQLite; only the cloud is a fake HTTP server that counts what reaches it.
 */

const LAN_HOST = '192.168.1.50:3100';
const NOW_ISO = '2026-12-23T10:00:00.000Z';
const logger = { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} } as any;

const GRILL = {
  id: 'st-grill',
  tenantId: 'tenant-a',
  locationId: 'loc-a',
  code: 'grill',
  name: 'Roštilj',
  displayOrder: 1,
  settings: {},
  isActive: true,
  createdAt: '2026-12-01T00:00:00.000Z',
  updatedAt: '2026-12-02T00:00:00.000Z',
};
const BAR = { ...GRILL, id: 'st-bar', code: 'bar', name: 'Šank', displayOrder: 2 };

const CLOUD_EXPO = {
  orders: [
    {
      orderId: 'cloud-only',
      orderNumber: 7,
      status: 'sent',
      tableId: null,
      tableName: 'Sto 1',
      areaName: null,
      stations: [],
      overallState: 'QUEUED',
      allReady: false,
      oldestQueuedAt: NOW_ISO,
      allReadyAt: null,
    },
  ],
};

type Mode = 'ok' | 'down' | 'bad502' | 'expired402' | 'refuse401';

describe('offline kitchen: the expo view', () => {
  let db: Database.Database;
  let app: FastifyInstance;
  let server: http.Server;
  let mode: Mode;
  let expoGets: number;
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

  const expo = (who = screen) =>
    app.inject({
      method: 'GET',
      url: '/api/backend/kds/expo?locationId=loc-a',
      headers: { host: LAN_HOST, ...who },
    });
  const stationList = () =>
    app.inject({
      method: 'GET',
      url: '/api/backend/kds/stations',
      headers: { host: LAN_HOST, ...screen },
    });

  /** The cloud is judged unreachable by the screen's selector: no request is made on its behalf. */
  function cloudKnownDown() {
    mode = 'down';
    selector.report(false);
    selector.report(false);
    selector.shouldProbe(); // use up the one probe
  }
  /** Fills the station cache from the (fake) cloud, then declares the cloud gone. */
  async function goOffline() {
    expect((await stationList()).statusCode).toBe(200);
    cloudKnownDown();
  }

  function order(
    id: string,
    over: { tenant?: string; location?: string; closed?: boolean; table?: string | null } = {}
  ) {
    db.prepare(
      `INSERT INTO local_orders
         (id, tenant_id, location_id, table_id, business_date, local_sequence, closed_at)
       VALUES (?, ?, ?, ?, '2026-12-23', ?, ?)`
    ).run(
      id,
      over.tenant ?? 'tenant-a',
      over.location ?? 'loc-a',
      over.table ?? null,
      Number(id.replace(/\D/g, '')) || 1,
      over.closed ? NOW_ISO : null
    );
  }
  function item(
    id: string,
    orderId: string,
    station: string | null,
    status: 'queued' | 'preparing' | 'ready' | 'cancelled',
    over: {
      sentAt?: string;
      readyAt?: string | null;
      voided?: boolean;
      tenant?: string;
      location?: string;
    } = {}
  ) {
    db.prepare(
      `INSERT INTO local_order_items
         (id, local_order_id, product_name, quantity, unit_price_minor, line_total_minor, status)
       VALUES (?, ?, 'Jelo', 1, 100, 100, ?)`
    ).run(id, orderId, over.voided ? 'voided' : 'sent');
    db.prepare(
      `INSERT INTO local_kds_items
         (tenant_id, item_id, location_id, local_order_id, station_id, status, sent_at, ready_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ).run(
      over.tenant ?? 'tenant-a',
      id,
      over.location ?? 'loc-a',
      orderId,
      station,
      status,
      over.sentAt ?? '2026-12-23T09:50:00.000Z',
      over.readyAt ?? (status === 'ready' ? '2026-12-23T09:55:00.000Z' : null),
      NOW_ISO
    );
  }
  /** A copy of the cloud board (one station key), as writeCloudBoard leaves it. */
  function mirrorOrder(
    orderId: string,
    header: Record<string, unknown>,
    stationKey = '',
    over: { tenant?: string; location?: string } = {}
  ) {
    const tenant = over.tenant ?? 'tenant-a';
    const location = over.location ?? 'loc-a';
    db.prepare(
      `INSERT OR REPLACE INTO kds_cloud_mirror_state (tenant_id, location_id, station_key, last_synced_at)
       VALUES (?, ?, ?, ?)`
    ).run(tenant, location, stationKey, NOW_ISO);
    db.prepare(
      `INSERT OR REPLACE INTO kds_cloud_mirror_orders (tenant_id, location_id, station_key, order_id, order_json)
       VALUES (?, ?, ?, ?, ?)`
    ).run(tenant, location, stationKey, orderId, JSON.stringify(header));
  }
  function mirrorItem(
    itemId: string,
    orderId: string,
    station: string,
    status: 'sent' | 'preparing' | 'ready',
    over: {
      stationKey?: string;
      sentAt?: string;
      readyAt?: string | null;
      offBoard?: boolean;
      tenant?: string;
      location?: string;
    } = {}
  ) {
    db.prepare(
      `INSERT INTO kds_cloud_mirror_items
         (tenant_id, location_id, station_key, item_id, order_id, status, item_json, sent_at, ready_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ).run(
      over.tenant ?? 'tenant-a',
      over.location ?? 'loc-a',
      over.stationKey ?? '',
      itemId,
      orderId,
      status,
      JSON.stringify({
        productName: 'Piće',
        kitchenStation: station,
        ...(over.offBoard ? { offBoard: true } : {}),
      }),
      over.sentAt ?? '2026-12-23T09:40:00.000Z',
      over.readyAt ?? (status === 'ready' ? '2026-12-23T09:50:00.000Z' : null)
    );
  }
  function unansweredBump(itemId: string, orderId: string, to: 'preparing' | 'ready', at: string) {
    db.prepare(
      `INSERT INTO kds_bump_log
         (id, tenant_id, location_id, device_id, order_id, item_id, from_status, to_status,
          base_revision, new_revision, dedupe_key, occurred_at, sync_result)
       VALUES (?, 'tenant-a', 'loc-a', 'kds-1', ?, ?, 'sent', ?, 0, 1, ?, ?, NULL)`
    ).run(`b-${itemId}`, orderId, itemId, to, `k-${itemId}`, at);
  }

  beforeEach(async () => {
    mode = 'ok';
    expoGets = 0;
    server = http.createServer((req, res) => {
      req.resume();
      req.on('end', () => {
        if (mode === 'down') return void req.socket.destroy();
        res.setHeader('content-type', 'application/json');
        if (req.url?.startsWith('/api/v1/kds/stations'))
          return void res.end(JSON.stringify([GRILL, BAR]));
        if (req.url?.startsWith('/api/v1/kds/expo')) {
          expoGets += 1;
          if (mode === 'bad502') {
            res.statusCode = 502;
            return void res.end('upstream');
          }
          if (mode === 'expired402') {
            res.statusCode = 402;
            return void res.end('{"code":"subscription_expired"}');
          }
          if (mode === 'refuse401') {
            res.statusCode = 401;
            return void res.end('{"statusCode":401}');
          }
          return void res.end(JSON.stringify(CLOUD_EXPO));
        }
        if (req.url?.startsWith('/api/v1/kds/board')) {
          if (mode === 'refuse401') {
            res.statusCode = 401;
            return void res.end('{"statusCode":401}');
          }
          if (mode === 'bad502') {
            res.statusCode = 502;
            return void res.end('upstream');
          }
        }
        res.end('{}');
      });
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    const cloudUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

    db = new Database(':memory:');
    db.pragma('foreign_keys = ON');
    runMigrations(db);
    licence = { isLocked: false, reasonCode: 'OK' };
    selector = new KdsSourceSelector({ now: () => 0, probeIntervalMs: 1e12 });
    screen = pair('kds-1', 'kds');

    app = Fastify();
    registerDeviceAuth(app, new DeviceAuthService(db, logger), logger, {});
    await registerCloudProxy(app, {
      cloudApiUrl: cloudUrl,
      deviceId: 'gateway-1',
      deviceCredential: 'gateway-secret',
      localKds: {
        service: new LocalKdsService(db, logger, { now: () => new Date(NOW_ISO) }),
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

  describe('the cloud answers', () => {
    it('passes its own body through, untouched, and builds nothing locally', async () => {
      order('lo-1');
      item('i1', 'lo-1', 'grill', 'queued');
      const res = await expo();
      expect(res.statusCode).toBe(200);
      expect(res.headers['x-kds-source']).toBe('cloud');
      expect(res.json()).toEqual(CLOUD_EXPO); // not the local order lo-1
      expect(expoGets).toBe(1);
    });

    it('a cloud refusal (401) reaches the screen: the local view is not a way around it', async () => {
      mode = 'refuse401';
      order('lo-1');
      item('i1', 'lo-1', 'grill', 'queued');
      const res = await expo();
      expect(res.statusCode).toBe(401);
      expect(res.headers['x-kds-source']).toBe('cloud');
    });
  });

  describe('a screen the cloud refused stays refused while the cloud cannot be asked', () => {
    const board = (who = screen) =>
      app.inject({
        method: 'GET',
        url: '/api/backend/kds/board?locationId=loc-a',
        headers: { host: LAN_HOST, ...who },
      });
    beforeEach(() => {
      order('lo-1');
      item('i1', 'lo-1', 'grill', 'queued');
    });

    it('expo: a 401 and then a 502 is still a 401, not the local view', async () => {
      mode = 'refuse401';
      expect((await expo()).statusCode).toBe(401);
      mode = 'bad502';
      const res = await expo();
      expect(res.statusCode).toBe(401);
      expect(res.headers['x-kds-source']).toBe('cloud');
      expect(res.body).not.toContain('lo-1');
    });

    it('expo: also when the cloud is then known to be down, and under a real expiry', async () => {
      mode = 'refuse401';
      await expo();
      cloudKnownDown();
      expect((await expo()).statusCode).toBe(401);
      licence = { isLocked: true, reasonCode: 'ENTITLEMENT_EXPIRED', plainExpiry: true };
      expect((await expo()).statusCode).toBe(401);
    });

    it("expo: another terminal is not affected by this one's refusal", async () => {
      mode = 'refuse401';
      await expo();
      mode = 'bad502';
      const other = pair('kds-2', 'kds');
      const res = await expo(other);
      expect(res.statusCode).toBe(200);
      expect(res.headers['x-kds-source']).toBe('local');
    });

    it('expo: once the cloud accepts the screen again the refusal is forgotten', async () => {
      mode = 'refuse401';
      await expo();
      mode = 'ok';
      expect((await expo()).statusCode).toBe(200);
      mode = 'bad502';
      expect((await expo()).headers['x-kds-source']).toBe('local');
    });

    it('board: a 401 and then two failures is still a 401, not the local board', async () => {
      mode = 'refuse401';
      expect((await board()).statusCode).toBe(401);
      mode = 'bad502';
      for (let i = 0; i < 3; i += 1) {
        const res = await board();
        expect(res.statusCode).not.toBe(200);
        expect(res.headers['x-kds-source']).not.toBe('local');
      }
    });
  });
  describe("the cloud's last good expo answer decides which of its orders are live", () => {
    /** The screen reads expo once while the cloud answers, which keeps that answer. */
    const readWhileLive = async () => expect((await expo()).statusCode).toBe(200);
    const ids = async () => (await expo()).json().orders.map((o: any) => o.orderId);

    it('an order the answer no longer lists is not brought back by an old station board copy', async () => {
      mirrorOrder('c-old', { orderNumber: 3, status: 'sent' });
      mirrorItem('ci-old', 'c-old', 'grill', 'sent');
      await readWhileLive();
      await goOffline();
      expect(await ids()).toEqual(['cloud-only']);
    });

    it("the answer's own line is shown as the cloud gave it", async () => {
      await readWhileLive();
      await goOffline();
      const res = await expo();
      expect(res.headers['x-kds-source']).toBe('local');
      expect(res.json().orders).toEqual(CLOUD_EXPO.orders);
    });

    it('an order the answer lists is shown once, from the answer, not rebuilt from an older board copy', async () => {
      mirrorOrder('cloud-only', { orderNumber: 7, status: 'sent' });
      mirrorItem('m1', 'cloud-only', 'grill', 'sent');
      await readWhileLive();
      db.prepare(
        `UPDATE kds_cloud_mirror_state SET last_synced_at = '2026-12-23T10:00:30.000Z'`
      ).run();
      await goOffline();
      const orders = (await expo()).json().orders;
      expect(orders).toEqual(CLOUD_EXPO.orders);
    });

    it('a board copy synced AFTER the answer is an order sent since: it is shown', async () => {
      await readWhileLive();
      mirrorOrder('c-new', { orderNumber: 8, status: 'sent' });
      mirrorItem('ci-new', 'c-new', 'grill', 'sent');
      db.prepare(
        `UPDATE kds_cloud_mirror_state SET last_synced_at = '2026-12-23T10:00:30.000Z'`
      ).run();
      await goOffline();
      expect(await ids()).toEqual(expect.arrayContaining(['cloud-only', 'c-new']));
    });

    it('a tap of ours the cloud has not answered rebuilds that order from the item rows', async () => {
      mirrorOrder('cloud-only', { orderNumber: 7, status: 'sent' });
      mirrorItem('m1', 'cloud-only', 'grill', 'sent');
      await readWhileLive();
      unansweredBump('m1', 'cloud-only', 'ready', '2026-12-23T09:59:00.000Z');
      await goOffline();
      const [o] = (await expo()).json().orders;
      expect(o).toMatchObject({ orderId: 'cloud-only', overallState: 'READY', allReady: true });
    });

    it('a refusal of the terminal drops the kept answer', async () => {
      await readWhileLive();
      expect(db.prepare('SELECT COUNT(*) AS c FROM kds_cloud_mirror_expo').get()).toEqual({ c: 1 });
      mode = 'refuse401';
      expect((await expo()).statusCode).toBe(401);
      expect(db.prepare('SELECT COUNT(*) AS c FROM kds_cloud_mirror_expo').get()).toEqual({ c: 0 });
    });

    it('a 200 that is not an expo answer does not replace the kept one', () => {
      const scope = { tenantId: 'tenant-a', locationId: 'loc-a' };
      expect(writeCloudExpo(db, scope, JSON.stringify(CLOUD_EXPO), NOW_ISO)).toBe(true);
      for (const bad of [
        'not json',
        '{}',
        '{"orders":[{"orderId":1,"stations":[]}]}',
        '{"orders":[{"orderId":"x"}]}',
      ]) {
        expect(writeCloudExpo(db, scope, bad, '2026-12-23T11:00:00.000Z')).toBe(false);
      }
      expect(readCloudExpo(db, scope, NOW_ISO)).toMatchObject({
        orders: [{ orderId: 'cloud-only' }],
        lastSyncedAt: NOW_ISO,
      });
    });

    it("another location's answer is never read", async () => {
      writeCloudExpo(
        db,
        { tenantId: 'tenant-a', locationId: 'loc-b' },
        JSON.stringify(CLOUD_EXPO),
        NOW_ISO
      );
      writeCloudExpo(
        db,
        { tenantId: 'tenant-b', locationId: 'loc-a' },
        JSON.stringify(CLOUD_EXPO),
        NOW_ISO
      );
      cloudKnownDown();
      const res = await expo();
      expect(res.json()).toMatchObject({ orders: [], lastSyncedAt: null, mirrorEmpty: true });
    });
  });

  describe('what the local rows put on the pass', () => {
    const ids = async () => (await expo()).json().orders.map((o: any) => o.orderId);

    it('a finished item stays on the pass for the expo window, not for ever', async () => {
      order('lo-1');
      item('i1', 'lo-1', 'grill', 'ready', { readyAt: '2026-12-23T09:30:00.000Z' }); // 30 min
      order('lo-2');
      item('i2', 'lo-2', 'grill', 'ready', { readyAt: '2026-12-23T08:30:00.000Z' }); // 90 min
      cloudKnownDown();
      expect(await ids()).toEqual(['lo-1']);
    });

    it('a finished item of an order the till marked stale is not shown', async () => {
      order('lo-1');
      item('i1', 'lo-1', 'grill', 'ready');
      db.prepare(`UPDATE local_orders SET stale_at = ? WHERE id = 'lo-1'`).run(NOW_ISO);
      cloudKnownDown();
      expect(await ids()).toEqual([]);
    });

    it('a cloud that fails mid-request (not yet judged down) still gets the local view', async () => {
      order('lo-1');
      item('i1', 'lo-1', 'grill', 'queued');
      mode = 'down'; // the socket is destroyed: fetching the cloud's expo throws
      const res = await expo();
      expect(res.statusCode).toBe(200);
      expect(res.headers['x-kds-source']).toBe('local');
      expect(res.json().orders.map((o: any) => o.orderId)).toEqual(['lo-1']);
    });
  });

  describe('the local view says how old it is, and when it knows nothing', () => {
    it('no copy and nothing of our own: an empty list means unknown (mirrorEmpty), not quiet', async () => {
      cloudKnownDown();
      expect((await expo()).json()).toMatchObject({
        orders: [],
        lastSyncedAt: null,
        mirrorEmpty: true,
      });
    });

    it('our own order and no copy: lastSyncedAt is null but the list is not empty-unknown', async () => {
      order('lo-1');
      item('i1', 'lo-1', 'grill', 'queued');
      cloudKnownDown();
      expect((await expo()).json()).toMatchObject({ lastSyncedAt: null, mirrorEmpty: false });
    });

    it('with the cloud answer kept, it says since when', async () => {
      expect((await expo()).statusCode).toBe(200);
      cloudKnownDown();
      expect((await expo()).json()).toMatchObject({ lastSyncedAt: NOW_ISO, mirrorEmpty: false });
    });

    it('a station board copy alone also dates the view', async () => {
      mirrorOrder('c1', { orderNumber: 1, status: 'sent' });
      mirrorItem('ci1', 'c1', 'grill', 'sent');
      cloudKnownDown();
      expect((await expo()).json()).toMatchObject({ lastSyncedAt: NOW_ISO, mirrorEmpty: false });
    });
  });

  describe('the cloud is away: the gateway builds the view from its own rows', () => {
    it('one order, two stations: names from the cached list, aggregate status as the cloud derives it', async () => {
      order('lo-1');
      item('i1', 'lo-1', 'grill', 'queued', { sentAt: '2026-12-23T09:50:00.000Z' });
      item('i2', 'lo-1', 'grill', 'preparing', { sentAt: '2026-12-23T09:52:00.000Z' });
      item('i3', 'lo-1', 'bar', 'ready', { readyAt: '2026-12-23T09:55:00.000Z' });
      await goOffline();
      const getsBefore = expoGets;

      const res = await expo();
      expect(res.statusCode).toBe(200);
      expect(res.headers['x-kds-source']).toBe('local');
      expect(expoGets).toBe(getsBefore); // nobody waited for a dead cloud
      const [o] = res.json().orders;
      expect(res.json().orders).toHaveLength(1);
      expect(o).toMatchObject({
        orderId: 'lo-1',
        orderNumber: 'L-1',
        overallState: 'IN_PROGRESS',
        allReady: false,
        allReadyAt: null,
        oldestQueuedAt: '2026-12-23T09:50:00.000Z',
      });
      expect(o.stations).toEqual([
        {
          stationId: 'st-grill',
          stationCode: 'grill',
          stationName: 'Roštilj',
          status: 'preparing',
          ticketCount: 2,
          oldestQueuedAt: '2026-12-23T09:50:00.000Z',
          readyAt: null,
        },
        {
          stationId: 'st-bar',
          stationCode: 'bar',
          stationName: 'Šank',
          status: 'ready',
          ticketCount: 1,
          oldestQueuedAt: '2026-12-23T09:50:00.000Z',
          readyAt: '2026-12-23T09:55:00.000Z',
        },
      ]);
    });

    it('every station ready: allReady, and allReadyAt is the last station to finish', async () => {
      order('lo-1');
      item('i1', 'lo-1', 'grill', 'ready', { readyAt: '2026-12-23T09:54:00.000Z' });
      item('i2', 'lo-1', 'bar', 'ready', { readyAt: '2026-12-23T09:57:00.000Z' });
      await goOffline();
      const [o] = (await expo()).json().orders;
      expect(o).toMatchObject({
        overallState: 'READY',
        allReady: true,
        allReadyAt: '2026-12-23T09:57:00.000Z',
      });
    });

    it('one station ready, the other not started: partially ready, not ready', async () => {
      order('lo-1');
      item('i1', 'lo-1', 'grill', 'ready');
      item('i2', 'lo-1', 'bar', 'queued');
      await goOffline();
      const [o] = (await expo()).json().orders;
      expect(o).toMatchObject({ overallState: 'PARTIALLY_READY', allReady: false });
    });

    it('a ready station that finished long ago stays in the order (the board would have dropped it)', async () => {
      order('lo-1');
      item('i1', 'lo-1', 'grill', 'ready', { readyAt: '2026-12-23T08:00:00.000Z' });
      item('i2', 'lo-1', 'bar', 'preparing');
      await goOffline();
      const [o] = (await expo()).json().orders;
      expect(o.stations.map((s: any) => [s.stationCode, s.status])).toEqual([
        ['grill', 'ready'],
        ['bar', 'preparing'],
      ]);
    });

    it('a voided or cancelled item is not expedited; an order left with nothing drops out', async () => {
      order('lo-1');
      item('i1', 'lo-1', 'grill', 'queued', { voided: true });
      item('i2', 'lo-1', 'bar', 'cancelled');
      order('lo-2');
      item('i3', 'lo-2', 'grill', 'queued', { voided: true });
      item('i4', 'lo-2', 'bar', 'queued');
      await goOffline();
      const orders = (await expo()).json().orders;
      expect(orders.map((o: any) => o.orderId)).toEqual(['lo-2']);
      expect(orders[0].stations).toHaveLength(1);
      expect(orders[0].stations[0]).toMatchObject({ stationCode: 'bar', ticketCount: 1 });
    });

    it('a closed bill keeps its dishes still in the kitchen, but not the ones already finished', async () => {
      order('lo-1', { closed: true });
      item('i1', 'lo-1', 'grill', 'preparing');
      item('i2', 'lo-1', 'bar', 'ready');
      await goOffline();
      const [o] = (await expo()).json().orders;
      expect(o.stations.map((s: any) => s.stationCode)).toEqual(['grill']);
    });

    it('an item sent without a station is shown in a cell of its own, never dropped', async () => {
      order('lo-1');
      item('i1', 'lo-1', null, 'queued');
      item('i2', 'lo-1', 'grill', 'queued');
      await goOffline();
      const [o] = (await expo()).json().orders;
      expect(o.stations.map((s: any) => s.stationId).sort()).toEqual(['st-grill', 'unrouted']);
      expect(o.stations.find((s: any) => s.stationId === 'unrouted')).toMatchObject({
        stationName: 'Bez stanice',
        ticketCount: 1,
      });
    });

    it('orders come oldest first', async () => {
      order('lo-1');
      item('i1', 'lo-1', 'grill', 'queued', { sentAt: '2026-12-23T09:58:00.000Z' });
      order('lo-2');
      item('i2', 'lo-2', 'grill', 'queued', { sentAt: '2026-12-23T09:30:00.000Z' });
      await goOffline();
      expect((await expo()).json().orders.map((o: any) => o.orderId)).toEqual(['lo-2', 'lo-1']);
    });

    it('a local order and a cloud-copy order are ordered together, oldest first', async () => {
      order('lo-1');
      item('i1', 'lo-1', 'grill', 'queued', { sentAt: '2026-12-23T09:58:00.000Z' });
      mirrorOrder('cloud-1', { orderNumber: 41, status: 'sent' });
      mirrorItem('m1', 'cloud-1', 'grill', 'sent', { sentAt: '2026-12-23T09:30:00.000Z' });
      await goOffline();
      expect((await expo()).json().orders.map((o: any) => o.orderId)).toEqual(['cloud-1', 'lo-1']);
    });

    it('a cloud already known to be down is not asked on every poll, even if it would answer', async () => {
      order('lo-1');
      item('i1', 'lo-1', 'grill', 'queued');
      await goOffline();
      mode = 'ok'; // it would answer now, but the screen has not been told to probe yet
      const res = await expo();
      expect(res.headers['x-kds-source']).toBe('local');
      expect(expoGets).toBe(0);
    });

    it('older than the board keeps anything (12 h) is not shown', async () => {
      order('lo-1');
      item('i1', 'lo-1', 'grill', 'queued', { sentAt: '2026-12-22T21:00:00.000Z' });
      await goOffline();
      expect((await expo()).json().orders).toEqual([]);
    });

    it("another tenant's and another location's rows are never in this screen's view", async () => {
      order('lo-1');
      item('i1', 'lo-1', 'grill', 'queued');
      order('lo-2', { tenant: 'tenant-b' });
      item('i2', 'lo-2', 'grill', 'queued', { tenant: 'tenant-b' });
      order('lo-3', { location: 'loc-b' });
      item('i3', 'lo-3', 'grill', 'queued', { location: 'loc-b' });
      mirrorOrder('c-b', { orderNumber: 9, status: 'sent' }, '', { tenant: 'tenant-b' });
      mirrorItem('m-b', 'c-b', 'grill', 'sent', { tenant: 'tenant-b' });
      mirrorOrder('c-l', { orderNumber: 10, status: 'sent' }, '', { location: 'loc-b' });
      mirrorItem('m-l', 'c-l', 'grill', 'sent', { location: 'loc-b' });
      await goOffline();
      expect((await expo()).json().orders.map((o: any) => o.orderId)).toEqual(['lo-1']);
    });
  });

  describe('orders the cloud owns (QR, a till that works through the cloud): its last board copy', () => {
    it('shows the copy with the cloud number, table and area, per station', async () => {
      mirrorOrder('cloud-1', {
        orderNumber: 41,
        status: 'sent',
        tableId: 't9',
        tableName: 'Sto 9',
        areaName: 'Bašta',
      });
      mirrorItem('m1', 'cloud-1', 'grill', 'ready', { readyAt: '2026-12-23T09:50:00.000Z' });
      mirrorItem('m2', 'cloud-1', 'bar', 'sent');
      await goOffline();
      const [o] = (await expo()).json().orders;
      expect(o).toMatchObject({
        orderId: 'cloud-1',
        orderNumber: 41,
        tableId: 't9',
        tableName: 'Sto 9',
        areaName: 'Bašta',
        overallState: 'PARTIALLY_READY',
        allReady: false,
      });
      expect(o.stations.map((s: any) => [s.stationCode, s.status])).toEqual([
        ['grill', 'ready'],
        ['bar', 'queued'],
      ]);
    });

    it('a bump tapped here and not yet answered goes over the copy', async () => {
      mirrorOrder('cloud-1', { orderNumber: 41, status: 'sent' });
      mirrorItem('m1', 'cloud-1', 'grill', 'ready', { readyAt: '2026-12-23T09:50:00.000Z' });
      mirrorItem('m2', 'cloud-1', 'bar', 'sent');
      unansweredBump('m2', 'cloud-1', 'ready', '2026-12-23T09:58:00.000Z');
      await goOffline();
      const [o] = (await expo()).json().orders;
      expect(o).toMatchObject({
        overallState: 'READY',
        allReady: true,
        allReadyAt: '2026-12-23T09:58:00.000Z',
      });
    });

    it('an item that has a local row is counted once, by its local state', async () => {
      order('lo-1');
      item('x', 'lo-1', 'grill', 'preparing');
      mirrorOrder('lo-1', { orderNumber: 55, status: 'sent' });
      mirrorItem('x', 'lo-1', 'grill', 'ready');
      await goOffline();
      const [o] = (await expo()).json().orders;
      expect(o.orderNumber).toBe(55); // the card the kitchen already knows
      expect(o.stations).toHaveLength(1);
      expect(o.stations[0]).toMatchObject({ status: 'preparing', ticketCount: 1 });
    });

    it('an item the till voided, or the cloud cancelled, is not shown from a stale copy', async () => {
      order('lo-1');
      item('v', 'lo-1', 'grill', 'queued', { voided: true });
      db.prepare(`DELETE FROM local_kds_items WHERE item_id = 'v'`).run(); // taken over, no kitchen row
      mirrorOrder('lo-1', { orderNumber: 55, status: 'sent' });
      mirrorItem('v', 'lo-1', 'grill', 'sent');
      mirrorItem('gone', 'lo-1', 'bar', 'sent', { offBoard: true });
      await goOffline();
      expect((await expo()).json().orders).toEqual([]);
    });

    it('the same item on two screens copies is one ticket, from the freshest copy', async () => {
      mirrorOrder('cloud-1', { orderNumber: 41, status: 'sent' }, '');
      mirrorItem('m1', 'cloud-1', 'grill', 'sent', { stationKey: '' });
      mirrorOrder('cloud-1', { orderNumber: 41, status: 'sent' }, 'st-grill');
      mirrorItem('m1', 'cloud-1', 'grill', 'preparing', { stationKey: 'st-grill' });
      db.prepare(
        `UPDATE kds_cloud_mirror_state SET last_synced_at = '2026-12-23T09:00:00.000Z' WHERE station_key = ''`
      ).run();
      await goOffline();
      const [o] = (await expo()).json().orders;
      expect(o.stations).toHaveLength(1);
      expect(o.stations[0]).toMatchObject({ ticketCount: 1, status: 'preparing' });
    });
  });

  describe('when the local view is served', () => {
    beforeEach(() => {
      order('lo-1');
      item('i1', 'lo-1', 'grill', 'queued');
    });

    it('a 5xx on the first request: this poll is answered locally', async () => {
      mode = 'bad502';
      const res = await expo();
      expect(res.statusCode).toBe(200);
      expect(res.headers['x-kds-source']).toBe('local');
      expect(res.json().orders.map((o: any) => o.orderId)).toEqual(['lo-1']);
    });

    it('a real expiry keeps the kitchen working from here, without asking the cloud', async () => {
      licence = { isLocked: true, reasonCode: 'ENTITLEMENT_EXPIRED', plainExpiry: true };
      const res = await expo();
      expect(res.statusCode).toBe(200);
      expect(res.headers['x-kds-source']).toBe('local');
      expect(expoGets).toBe(0);
    });

    it("the cloud's own subscription_expired answer is served locally too", async () => {
      mode = 'expired402';
      const res = await expo();
      expect(res.statusCode).toBe(200);
      expect(res.headers['x-kds-source']).toBe('local');
    });

    it.each([
      [
        'suspended',
        { isLocked: true, reasonCode: 'ENTITLEMENT_SUSPENDED', plainExpiry: false },
        423,
      ],
      ['revoked', { isLocked: true, reasonCode: 'INSTALLATION_REVOKED', plainExpiry: false }, 423],
      ['no licence', { isLocked: true, reasonCode: 'ENTITLEMENT_MISSING' }, 402],
    ])('licence %s: refused, nothing built, the cloud not asked', async (_n, state, status) => {
      licence = state;
      const res = await expo();
      expect(res.statusCode).toBe(status);
      expect(expoGets).toBe(0);
    });

    it('a device with no location is refused, not shown a view of everything', async () => {
      const credential = generateDeviceCredential();
      db.prepare(
        `INSERT INTO device (id, site_id, name, credential_hash, tenant_id, location_id, status, cloud_device_id, device_type)
         VALUES ('kds-2', 'site', 'kds-2', ?, 'tenant-a', NULL, 'active', 'cloud-kds-2', 'kds')`
      ).run(sha256Hex(credential));
      const res = await expo({ 'x-device-id': 'kds-2', 'x-device-credential': credential });
      expect(res.statusCode).toBe(400);
      expect(res.json()).toMatchObject({ code: 'KDS_LOCATION_REQUIRED' });
    });
  });
});
