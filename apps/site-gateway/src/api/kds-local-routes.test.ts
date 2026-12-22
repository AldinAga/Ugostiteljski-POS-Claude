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
import { judgeKdsLicence } from '../components/kds/kds-licence-gate.js';
import { registerCloudProxy } from './cloud-proxy.js';

/**
 * A REAL proxy and a REAL SQLite file-less database in front of a fake cloud that records what it
 * is asked. The fake cloud has modes, so "the cloud is down" is a closed socket, not a stub.
 */

const LAN_HOST = '192.168.1.50:3100';
const ORIGIN = `http://${LAN_HOST}`;
const logger = { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} } as any;

type CloudMode = 'ok' | 'down' | 'unavailable' | 'expired';

interface Cloud {
  url: string;
  mode: CloudMode;
  seen: Array<{ method: string; url: string; headers: http.IncomingHttpHeaders }>;
  close: () => Promise<void>;
}

async function startCloud(): Promise<Cloud> {
  const cloud: Cloud = { url: '', mode: 'ok', seen: [], close: async () => {} };
  const server = http.createServer((req, res) => {
    cloud.seen.push({ method: req.method ?? '', url: req.url ?? '', headers: req.headers });
    if (cloud.mode === 'down') return void req.socket.destroy();
    res.setHeader('content-type', 'application/json');
    if (cloud.mode === 'unavailable') return void res.writeHead(503).end('{"statusCode":503}');
    if (cloud.mode === 'expired') {
      return void res
        .writeHead(402)
        .end(JSON.stringify({ statusCode: 402, code: 'subscription_expired', message: 'x' }));
    }
    res.end(JSON.stringify({ station: { id: 'cloud-station' }, orders: [], from: 'cloud' }));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  cloud.url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  cloud.close = async () => {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  };
  return cloud;
}

function pair(db: Database.Database, id: string, type: string, tenant = 'tenant-a') {
  const credential = generateDeviceCredential();
  db.prepare(
    `INSERT INTO device (id, site_id, name, credential_hash, tenant_id, location_id, status, cloud_device_id, device_type)
     VALUES (?, 'site', ?, ?, ?, 'loc-a', 'active', ?, ?)`
  ).run(id, id, sha256Hex(credential), tenant, `cloud-${id}`, type);
  return { 'x-device-id': id, 'x-device-credential': credential };
}

describe('local KDS routes (through the real cloud proxy)', () => {
  let cloud: Cloud;
  let db: Database.Database;
  let app: FastifyInstance;
  let kds: LocalKdsService;
  let selector: KdsSourceSelector;
  let tick: number;
  let licence: { isLocked: boolean; reasonCode?: string; plainExpiry?: boolean };
  let screen: Record<string, string>;
  let till: Record<string, string>;
  let otherTenant: Record<string, string>;

  async function build(extra: { serveLocalWhilePending?: boolean } = {}) {
    app = Fastify();
    registerDeviceAuth(app, new DeviceAuthService(db, logger), logger, {});
    await registerCloudProxy(app, {
      cloudApiUrl: cloud.url,
      deviceId: 'gateway-1',
      deviceCredential: 'gateway-secret',
      localKds: { service: kds, getLicenceState: async () => licence, selector, ...extra },
    });
    await app.ready();
  }

  const get = (url: string, who = screen) =>
    app.inject({ method: 'GET', url, headers: { host: LAN_HOST, ...who } });
  const bump = (
    itemId: string,
    body: Record<string, unknown> = { orderId: 'order-1', toStatus: 'preparing' },
    who = screen
  ) =>
    app.inject({
      method: 'PATCH',
      url: `/api/backend/kds/items/${itemId}/bump`,
      headers: { host: LAN_HOST, origin: ORIGIN, ...who },
      payload: body,
    });
  const outbox = () =>
    db.prepare(`SELECT id FROM outbox WHERE event_type = 'kds.item.bumped.offline'`).all();
  const settle = () => new Promise((resolve) => setTimeout(resolve, 80));

  beforeEach(async () => {
    cloud = await startCloud();
    db = new Database(':memory:');
    runMigrations(db);
    tick = 0;
    licence = { isLocked: false, reasonCode: 'OK' };
    selector = new KdsSourceSelector({ now: () => tick, probeIntervalMs: 10_000 });
    kds = new LocalKdsService(db, logger, { now: () => new Date('2026-12-22T10:00:00.000Z') });
    screen = pair(db, 'kds-1', 'kds');
    till = pair(db, 'pos-1', 'pos');
    otherTenant = pair(db, 'kds-b', 'kds', 'tenant-b');

    const orders = new LocalOrderService(db, logger, {
      now: () => new Date('2026-12-22T10:00:00.000Z'),
    });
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
    await build();
  });

  afterEach(async () => {
    await app.close();
    await cloud.close();
    db.close();
  });

  describe('routing', () => {
    it('the static kitchen routes win over the proxy wildcard, which still forwards everything else', async () => {
      const other = await get('/api/backend/orders?x=1');
      expect(other.statusCode).toBe(200);
      expect(cloud.seen.map((s) => s.url)).toContain('/api/v1/orders?x=1');

      const res = await bump('item-1');
      expect(res.statusCode).toBe(202);
      // The bump was answered here and never forwarded.
      expect(cloud.seen.some((s) => s.method === 'PATCH')).toBe(false);
    });

    it('proxies the board to the cloud while it answers, as the terminal and with the gateway identity', async () => {
      const res = await get('/api/backend/kds/board?stationId=grill');
      expect(res.statusCode).toBe(200);
      expect(res.headers['x-kds-source']).toBe('cloud');
      expect(res.json()).toMatchObject({ from: 'cloud' });
      const seen = cloud.seen.find((s) => s.url.startsWith('/api/v1/kds/board'))!;
      expect(seen.url).toBe('/api/v1/kds/board?stationId=grill');
      expect(seen.headers['x-device-id']).toBe('gateway-1');
      expect(seen.headers['x-terminal-id']).toBe('cloud-kds-1');
    });
  });

  describe('source choice', () => {
    it('serves its own board when the cloud does not answer, and only after two failures stays local', async () => {
      cloud.mode = 'down';
      const first = await get('/api/backend/kds/board?stationId=grill');
      expect(first.headers['x-kds-source']).toBe('local');
      expect(first.json().orders[0].items[0]).toMatchObject({ id: 'item-1', status: 'sent' });
      expect(selector.source()).toBe('cloud'); // one failure does not flip the source

      await get('/api/backend/kds/board?stationId=grill');
      expect(selector.source()).toBe('local');

      // In local mode the screen is not held up by the dead cloud: no new request per poll.
      const hits = cloud.seen.length;
      const third = await get('/api/backend/kds/board?stationId=grill');
      await settle();
      expect(third.headers['x-kds-source']).toBe('local');
      expect(cloud.seen.length).toBe(hits + 1); // exactly one probe, not one per poll
      await get('/api/backend/kds/board?stationId=grill');
      await settle();
      expect(cloud.seen.length).toBe(hits + 1);
    });

    it('a 5xx from the cloud counts as a failure, and the source returns after three good probes', async () => {
      cloud.mode = 'unavailable';
      await get('/api/backend/kds/board');
      await get('/api/backend/kds/board');
      expect(selector.source()).toBe('local');

      cloud.mode = 'ok';
      for (let i = 0; i < 3; i += 1) {
        tick += 11_000;
        await get('/api/backend/kds/board');
        await settle();
      }
      expect(selector.source()).toBe('cloud');
      const back = await get('/api/backend/kds/board');
      expect(back.headers['x-kds-source']).toBe('cloud');
    });

    it('hysteresis: one failure between good answers never makes the screen switch', async () => {
      cloud.mode = 'down';
      await get('/api/backend/kds/board');
      cloud.mode = 'ok';
      await get('/api/backend/kds/board');
      cloud.mode = 'down';
      await get('/api/backend/kds/board');
      expect(selector.source()).toBe('cloud');
    });

    it('with the cloud up, its board is used even while a local change is unsynced (default)', async () => {
      await bump('item-1');
      const res = await get('/api/backend/kds/board?stationId=grill');
      expect(res.headers['x-kds-source']).toBe('cloud');
    });

    it('can be told to serve the local board while changes are unsynced, and shows the new state', async () => {
      await app.close();
      await build({ serveLocalWhilePending: true });
      await bump('item-1');
      const res = await get('/api/backend/kds/board?stationId=grill');
      expect(res.headers['x-kds-source']).toBe('local');
      expect(res.json().orders[0].items[0]).toMatchObject({
        status: 'preparing',
        pendingSync: true,
        revision: 2,
      });
    });

    it('a cloud 402 subscription_expired gives the kitchen its own board with licenceLock expired', async () => {
      cloud.mode = 'expired';
      const res = await get('/api/backend/kds/board?stationId=grill');
      expect(res.statusCode).toBe(200);
      expect(res.json()).toMatchObject({ source: 'local', licenceLock: 'expired' });
    });
  });

  describe('bump', () => {
    it('answers 202 with the new state, then 200 noop for the same bump, with exactly one outbox row', async () => {
      const first = await bump('item-1');
      expect(first.statusCode).toBe(202);
      expect(first.json()).toEqual({
        itemId: 'item-1',
        orderId: 'order-1',
        status: 'preparing',
        revision: 2,
        pendingSync: true,
        source: 'local',
        licenceLock: null,
      });
      const second = await bump('item-1');
      expect(second.statusCode).toBe(200);
      expect(second.json()).toMatchObject({ noop: true, status: 'preparing', revision: 2 });
      expect(outbox()).toHaveLength(1);
    });

    it('only a kitchen screen may bump', async () => {
      const res = await bump('item-1', undefined, till);
      expect(res.statusCode).toBe(403);
      expect(res.json()).toMatchObject({ code: 'KDS_DEVICE_REQUIRED' });
      expect(outbox()).toHaveLength(0);
    });

    it("another tenant's screen gets 404 and changes nothing", async () => {
      const res = await bump('item-1', undefined, otherTenant);
      expect(res.statusCode).toBe(404);
      expect(res.json()).toMatchObject({ statusCode: 404, code: 'KDS_ITEM_NOT_FOUND' });
      expect(outbox()).toHaveLength(0);
    });

    it("another tenant's screen never sees this tenant's tickets on the local board", async () => {
      cloud.mode = 'down';
      await get('/api/backend/kds/board', otherTenant);
      const res = await get('/api/backend/kds/board', otherTenant);
      expect(res.headers['x-kds-source']).toBe('local');
      expect(res.json().orders).toEqual([]);
    });

    it('rejects a target status that is not a bump, and a missing order id', async () => {
      expect((await bump('item-1', { orderId: 'order-1', toStatus: 'sent' })).statusCode).toBe(400);
      expect((await bump('item-1', { toStatus: 'ready' })).statusCode).toBe(400);
      expect(outbox()).toHaveLength(0);
    });

    it('keeps the proxy rule that an unsafe call needs the gateway origin', async () => {
      const res = await app.inject({
        method: 'PATCH',
        url: '/api/backend/kds/items/item-1/bump',
        headers: { host: LAN_HOST, ...screen },
        payload: { orderId: 'order-1', toStatus: 'ready' },
      });
      expect(res.statusCode).toBe(403);
      expect(outbox()).toHaveLength(0);
    });
  });

  describe('licence', () => {
    it('a real expiry still lets the kitchen read the board and finish an existing item', async () => {
      licence = { isLocked: true, reasonCode: 'ENTITLEMENT_EXPIRED', plainExpiry: true };
      const board = await get('/api/backend/kds/board?stationId=grill');
      expect(board.statusCode).toBe(200);
      expect(board.json()).toMatchObject({ source: 'local', licenceLock: 'expired' });
      expect(board.json().orders[0].items[0].id).toBe('item-1');

      const res = await bump('item-1');
      expect(res.statusCode).toBe(202);
      expect(res.json().licenceLock).toBe('expired');
    });

    it('under a real expiry an item that does not exist is NEW: 402 subscription_expired', async () => {
      licence = { isLocked: true, reasonCode: 'ENTITLEMENT_EXPIRED', plainExpiry: true };
      const res = await bump('item-unknown');
      expect(res.statusCode).toBe(402);
      expect(res.json()).toMatchObject({ statusCode: 402, code: 'subscription_expired' });
    });

    it('a missing entitlement is 402 no_entitlement for reading and for bumping', async () => {
      for (const reasonCode of ['ENTITLEMENT_MISSING', 'ENTITLEMENT_MISSING_OFFLINE']) {
        licence = { isLocked: true, reasonCode };
        for (const res of [await get('/api/backend/kds/board'), await bump('item-1')]) {
          expect(res.statusCode).toBe(402);
          expect(res.json()).toMatchObject({ statusCode: 402, code: 'no_entitlement' });
        }
      }
      expect(outbox()).toHaveLength(0);
    });

    it('suspended, revoked, clock tamper and unknown states lock reading too: 423, nothing forwarded', async () => {
      for (const reasonCode of [
        'ENTITLEMENT_SUSPENDED',
        'INSTALLATION_REVOKED',
        'CLOCK_TAMPER_SUSPECTED',
        'SOMETHING_NEW',
      ]) {
        licence = { isLocked: true, reasonCode };
        for (const res of [await get('/api/backend/kds/board'), await bump('item-1')]) {
          expect(res.statusCode).toBe(423);
          expect(res.json()).toMatchObject({ statusCode: 423, reasonCode });
        }
      }
      expect(outbox()).toHaveLength(0);
      expect(cloud.seen.some((s) => s.url.startsWith('/api/v1/kds/board'))).toBe(false);
    });
  });
});

describe('judgeKdsLicence', () => {
  it('ENTITLEMENT_EXPIRED that is not a plain expiry (cancelled) locks, never keeps the kitchen open', () => {
    for (const state of [
      { isLocked: true, reasonCode: 'ENTITLEMENT_EXPIRED' },
      { isLocked: true, reasonCode: 'ENTITLEMENT_EXPIRED', plainExpiry: false },
    ]) {
      expect(judgeKdsLicence(state, { kind: 'read' })).toMatchObject({ allow: false, status: 423 });
    }
  });

  it('lets an unlocked licence through with no lock', () => {
    expect(judgeKdsLicence({ isLocked: false, reasonCode: 'OK' }, { kind: 'read' })).toEqual({
      allow: true,
      licenceLock: null,
    });
  });
});

describe('KdsSourceSelector', () => {
  it('starts on the cloud, needs two failures to go local and three successes to come back', () => {
    const s = new KdsSourceSelector();
    expect(s.source()).toBe('cloud');
    s.report(false);
    expect(s.source()).toBe('cloud');
    s.report(false);
    expect(s.source()).toBe('local');
    s.report(true);
    s.report(true);
    expect(s.source()).toBe('local');
    s.report(false); // a failure resets the run of good answers
    s.report(true);
    s.report(true);
    expect(s.source()).toBe('local');
    s.report(true);
    expect(s.source()).toBe('cloud');
  });
});
