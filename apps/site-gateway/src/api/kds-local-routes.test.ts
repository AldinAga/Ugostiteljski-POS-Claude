import Fastify, { type FastifyInstance } from 'fastify';
import Database from 'better-sqlite3';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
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
import { KDS_BUMP_EVENT_TYPE, LocalKdsService } from '../components/kds/local-kds.service.js';
import { createKdsSyncHooks } from '../components/kds/kds-sync-hooks.js';
import { KdsSourceSelector } from '../components/kds/kds-source-selector.js';
import { judgeKdsLicence } from '../components/kds/kds-licence-gate.js';
import { registerCloudProxy } from './cloud-proxy.js';
import type { LocalKdsRouteDeps } from './kds-local-routes.js';

/**
 * A REAL proxy and a REAL SQLite file-less database in front of a fake cloud that records what it
 * is asked. The fake cloud has modes, so "the cloud is down" is a closed socket, not a stub.
 */

const LAN_HOST = '192.168.1.50:3100';
const ORIGIN = `http://${LAN_HOST}`;
const logger = { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} } as any;

type CloudMode =
  'ok' | 'down' | 'unavailable' | 'expired' | 'forbidden' | 'revoked' | 'denied' | 'slow';

interface Cloud {
  url: string;
  mode: CloudMode;
  /** What GET /kds/board answers; the station is echoed with this code when its id is asked for. */
  board: { orders: unknown[] };
  stationCode: string;
  seen: Array<{
    method: string;
    url: string;
    headers: http.IncomingHttpHeaders;
    body: string;
  }>;
  /** In 'slow' mode the bump is answered when this resolves; `releaseBump` resolves it. */
  bumpGate: Promise<void>;
  releaseBump: () => void;
  close: () => Promise<void>;
}

async function startCloud(): Promise<Cloud> {
  const cloud: Cloud = {
    url: '',
    mode: 'ok',
    board: { orders: [] },
    stationCode: 'grill',
    seen: [],
    bumpGate: Promise.resolve(),
    releaseBump: () => {},
    close: async () => {},
  };
  cloud.bumpGate = new Promise<void>((resolve) => (cloud.releaseBump = resolve));
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      cloud.seen.push({
        method: req.method ?? '',
        url: req.url ?? '',
        headers: req.headers,
        body: Buffer.concat(chunks).toString('utf8'),
      });
      if (cloud.mode === 'down') return void req.socket.destroy();
      res.setHeader('content-type', 'application/json');
      if (cloud.mode === 'unavailable') return void res.writeHead(503).end('{"statusCode":503}');
      if (cloud.mode === 'expired') {
        return void res
          .writeHead(402)
          .end(JSON.stringify({ statusCode: 402, code: 'subscription_expired', message: 'x' }));
      }
      if (cloud.mode === 'forbidden' && req.method === 'PATCH') {
        return void res
          .writeHead(403)
          .end(JSON.stringify({ statusCode: 403, message: 'Missing required permission' }));
      }
      if (cloud.mode === 'denied') {
        return void res.writeHead(403).end(JSON.stringify({ statusCode: 403, message: 'denied' }));
      }
      if (cloud.mode === 'revoked') {
        return void res.writeHead(401).end(JSON.stringify({ statusCode: 401, message: 'revoked' }));
      }
      if (cloud.mode === 'slow' && req.method === 'PATCH') {
        // The cloud APPLIES the bump (it is in `seen`), but answers only when the test releases the
        // latch, i.e. after the gateway gave up. An ordering, not a wall-clock race.
        return void cloud.bumpGate.then(() => res.end(JSON.stringify({ from: 'cloud-bump' })));
      }
      if (req.method === 'PATCH') return void res.end(JSON.stringify({ from: 'cloud-bump' }));
      const asked = new URL(req.url ?? '', 'http://x').searchParams.get('stationId');
      res.end(
        JSON.stringify({
          station: { id: asked ?? 'cloud-station', code: cloud.stationCode },
          orders: cloud.board.orders,
          from: 'cloud',
        })
      );
    });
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

  async function build(
    extra: {
      serveLocalWhilePending?: boolean;
      now?: () => number;
      staleBoardMs?: number;
      cloudBumpTimeoutMs?: number;
      selectorFor?: LocalKdsRouteDeps['selectorFor'];
    } = {}
  ) {
    app = Fastify();
    registerDeviceAuth(app, new DeviceAuthService(db, logger), logger, {});
    await registerCloudProxy(app, {
      cloudApiUrl: cloud.url,
      deviceId: 'gateway-1',
      deviceCredential: 'gateway-secret',
      localKds: {
        service: kds,
        getLicenceState: async () => licence,
        // One selector for every screen here (the older tests are single-screen); the per-screen
        // behaviour has its own tests below, which build the app without this seam.
        selectorFor: () => selector,
        ...extra,
      },
    });
    await app.ready();
  }

  const get = (url: string, who = screen) =>
    app.inject({ method: 'GET', url, headers: { host: LAN_HOST, ...who } });
  const bump = (
    itemId: string,
    body: Record<string, unknown> = { orderId: 'order-1', toStatus: 'preparing' },
    who = screen,
    extraHeaders: Record<string, string> = {}
  ) =>
    app.inject({
      method: 'PATCH',
      url: `/api/backend/kds/items/${itemId}/bump`,
      headers: { host: LAN_HOST, origin: ORIGIN, ...who, ...extraHeaders },
      payload: body,
    });
  const cloudPatches = () => cloud.seen.filter((s) => s.method === 'PATCH');
  const outbox = () =>
    db.prepare(`SELECT id FROM outbox WHERE event_type = 'kds.item.bumped.offline'`).all();
  // The background probe is fire-and-forget, so a test cannot await it. It starts when the route
  // asks the selector `shouldProbe()` and ends in `report()` (after the probe has learned from the
  // answer), so settle() waits for every started probe to have reported instead of sleeping a
  // fixed time, which a loaded CI machine outlasts (CI run 51196473501).
  // Only reports that arrive while a probe is in flight count: the request path reports too, but
  // never with a probe pending (every request here is awaited).
  let probesInFlight: number;
  const settle = async () => {
    await vi.waitFor(() => expect(probesInFlight).toBe(0), { timeout: 10_000, interval: 5 });
    await new Promise((resolve) => setImmediate(resolve));
  };

  beforeEach(async () => {
    cloud = await startCloud();
    db = new Database(':memory:');
    runMigrations(db);
    tick = 0;
    licence = { isLocked: false, reasonCode: 'OK' };
    selector = new KdsSourceSelector({ now: () => tick, probeIntervalMs: 10_000 });
    probesInFlight = 0;
    const shouldProbe = selector.shouldProbe.bind(selector);
    selector.shouldProbe = () => {
      const probing = shouldProbe();
      if (probing) probesInFlight += 1;
      return probing;
    };
    const report = selector.report.bind(selector);
    selector.report = (ok: boolean) => {
      report(ok);
      if (probesInFlight > 0) probesInFlight -= 1;
    };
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
    it('one failed request is not an outage: a 503 with a retry hint, local only on the second', async () => {
      cloud.mode = 'down';
      const first = await get('/api/backend/kds/board?stationId=grill');
      expect(first.statusCode).toBe(503);
      expect(first.headers['retry-after']).toBe('2');
      expect(first.json()).toMatchObject({ code: 'KDS_CLOUD_UNREACHABLE', retryAfterSeconds: 2 });
      expect(selector.source()).toBe('cloud'); // one failure does not flip the source

      const second = await get('/api/backend/kds/board?stationId=grill');
      expect(selector.source()).toBe('local');
      expect(second.headers['x-kds-source']).toBe('local');
      expect(second.json().orders[0].items[0]).toMatchObject({ id: 'item-1', status: 'sent' });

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

    describe('the first failed request', () => {
      let clock: number;
      beforeEach(async () => {
        clock = 1_000_000;
        await app.close();
        await build({ now: () => clock, staleBoardMs: 15_000 });
      });

      it('shows the last good cloud board of that screen while it is fresh, and stays on the cloud', async () => {
        await get('/api/backend/kds/board?stationId=grill'); // good answer, remembered
        cloud.mode = 'down';
        clock += 10_000;
        const res = await get('/api/backend/kds/board?stationId=grill');
        expect(res.headers['x-kds-source']).toBe('cloud-stale');
        expect(res.json()).toMatchObject({ from: 'cloud' });
        expect(selector.source()).toBe('cloud');

        // The second failure in a row is the outage: the gateway's own board.
        const second = await get('/api/backend/kds/board?stationId=grill');
        expect(second.headers['x-kds-source']).toBe('local');
      });

      it('a 401 from the cloud deletes the cached boards of that screen: a revoked terminal is not served a stale one', async () => {
        await get('/api/backend/kds/board?stationId=grill'); // cached
        await get('/api/backend/kds/board'); // another query of the same screen, cached too
        cloud.mode = 'revoked';
        clock += 1_000;
        const revoked = await get('/api/backend/kds/board?stationId=grill');
        expect(revoked.statusCode).toBe(401); // the cloud's answer, passed on

        cloud.mode = 'down';
        clock += 1_000;
        const res = await get('/api/backend/kds/board?stationId=grill');
        expect(res.statusCode).toBe(503); // nothing stale to show
        expect(res.headers['x-kds-source']).toBeUndefined();
        // The screen's OTHER cached query went with it (the key is the screen, not the URL).
        selector.report(true); // a clean run again, so this is a first failure, not the second
        const other = await get('/api/backend/kds/board');
        expect(other.statusCode).toBe(503);
      });

      it('another screen keeps its cached board when this one is refused', async () => {
        const screenB = pair(db, 'kds-3', 'kds');
        await get('/api/backend/kds/board?stationId=grill', screenB); // B cached
        await get('/api/backend/kds/board?stationId=grill'); // A cached
        cloud.mode = 'revoked';
        await get('/api/backend/kds/board?stationId=grill'); // A refused
        cloud.mode = 'down';
        const b = await get('/api/backend/kds/board?stationId=grill', screenB);
        expect(b.headers['x-kds-source']).toBe('cloud-stale');
      });

      it('does not show a board older than the window, nor one that belongs to another screen or query', async () => {
        await get('/api/backend/kds/board?stationId=grill');
        cloud.mode = 'down';
        clock += 16_000;
        expect((await get('/api/backend/kds/board?stationId=grill')).statusCode).toBe(503);

        cloud.mode = 'ok';
        await get('/api/backend/kds/board?stationId=grill'); // fresh again, and the run is clean
        cloud.mode = 'down';
        const other = await get('/api/backend/kds/board?stationId=grill', otherTenant);
        expect(other.statusCode).toBe(503); // the cached board is not another screen's to see
      });

      it('a good answer in between resets the run, so failures far apart never go local', async () => {
        cloud.mode = 'down';
        await get('/api/backend/kds/board?stationId=grill');
        cloud.mode = 'ok';
        await get('/api/backend/kds/board?stationId=grill');
        cloud.mode = 'down';
        const res = await get('/api/backend/kds/board?stationId=grill');
        expect(res.headers['x-kds-source']).toBe('cloud-stale');
        expect(selector.source()).toBe('cloud');
      });
    });

    describe('the failure run is per screen', () => {
      let screenB: Record<string, string>;
      beforeEach(async () => {
        screenB = pair(db, 'kds-2', 'kds');
        await app.close();
        await build({ selectorFor: undefined }); // the real thing: one selector per screen
      });

      it('screen A failing twice does not push screen B to the local board', async () => {
        cloud.mode = 'down';
        await get('/api/backend/kds/board');
        const a = await get('/api/backend/kds/board');
        expect(a.headers['x-kds-source']).toBe('local'); // A's second failure in a row

        const b = await get('/api/backend/kds/board', screenB);
        expect(b.statusCode).toBe(503); // B's FIRST failure: a retry hint, not the local board
        expect(b.headers['x-kds-source']).toBeUndefined();
        const b2 = await get('/api/backend/kds/board', screenB);
        expect(b2.headers['x-kds-source']).toBe('local'); // its own second one
      });

      it("a good answer to screen A does not reset screen B's run", async () => {
        cloud.mode = 'down';
        expect((await get('/api/backend/kds/board', screenB)).statusCode).toBe(503); // B: 1 failure
        cloud.mode = 'ok';
        expect((await get('/api/backend/kds/board')).headers['x-kds-source']).toBe('cloud'); // A ok
        cloud.mode = 'down';
        const b = await get('/api/backend/kds/board', screenB);
        expect(b.headers['x-kds-source']).toBe('local'); // B's run was 1, A's success did not reset it
      });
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

    describe.each([
      ['denied', 403],
      ['revoked', 401],
    ] as const)(
      'a probe the cloud answers with %s (%i): reachable, but it refuses this terminal',
      (mode, status) => {
        it('three of them end the local mode, and the screen is then given the cloud refusal, not the local board', async () => {
          cloud.mode = 'down';
          await get('/api/backend/kds/board');
          await get('/api/backend/kds/board');
          expect(selector.source()).toBe('local');

          cloud.mode = mode;
          for (let i = 0; i < 3; i += 1) {
            tick += 11_000;
            const local = await get('/api/backend/kds/board');
            if (i === 0) {
              expect(local.headers['x-kds-source']).toBe('local'); // the probe never delays the poll
            } else {
              // The first probe already told us the cloud refuses this terminal: no local board now.
              expect(local.statusCode).toBe(status);
              expect(local.json().orders).toBeUndefined();
            }
            await settle();
          }
          expect(selector.source()).toBe('cloud');

          const refused = await get('/api/backend/kds/board');
          expect(refused.statusCode).toBe(status);
          expect(refused.headers['x-kds-source']).toBe('cloud');
          expect(refused.json().orders).toBeUndefined(); // no order, no table name
        });

        it('a bump from that terminal then goes to the cloud and is refused, not accepted locally', async () => {
          cloud.mode = 'down';
          await get('/api/backend/kds/board');
          await get('/api/backend/kds/board');
          cloud.mode = mode;
          for (let i = 0; i < 3; i += 1) {
            tick += 11_000;
            await get('/api/backend/kds/board');
            await settle();
          }
          await get('/api/backend/kds/board'); // the cloud's refusal reaches the screen

          const res = await bump('item-1');
          expect(res.statusCode).toBe(status);
          expect(cloudPatches()).toHaveLength(1);
          expect(outbox()).toHaveLength(0);
          expect(db.prepare(`SELECT status FROM local_kds_items`).all()).toEqual([
            { status: 'queued' },
          ]);
        });
      }
    );

    it('a 5xx probe is a failure, and one 5xx among good probes restarts the count of three', async () => {
      cloud.mode = 'down';
      await get('/api/backend/kds/board');
      await get('/api/backend/kds/board');
      for (const mode of ['ok', 'ok', 'unavailable', 'ok', 'ok'] as const) {
        cloud.mode = mode;
        tick += 11_000;
        await get('/api/backend/kds/board');
        await settle();
      }
      expect(selector.source()).toBe('local'); // the 5xx reset the run: never three in a row
    });

    it('the probe also learns the table names of the cloud board it got', async () => {
      const orders = new LocalOrderService(db, logger, {
        now: () => new Date('2026-12-22T10:00:00.000Z'),
      });
      orders.createOrder({
        id: 'order-t',
        tenantId: 'tenant-a',
        locationId: 'loc-a',
        tableId: 'table-9',
        businessDate: '2026-12-22',
      });
      orders.addItem('order-t', {
        id: 'item-t',
        productName: 'Gulas',
        quantity: 1,
        unitPriceMinor: 900,
        kitchenStation: 'grill',
      });
      orders.sendToKitchen('order-t');
      cloud.board = {
        orders: [{ orderId: 'order-t', tableId: 'table-9', tableName: 'Terasa 4', items: [] }],
      };

      // Local mode without a single normal cloud answer, then ONE answered probe (the cloud is
      // back but the selector has not switched yet): the name can only have come from the probe.
      cloud.mode = 'down';
      await get('/api/backend/kds/board');
      await get('/api/backend/kds/board');
      expect(selector.source()).toBe('local');
      cloud.mode = 'ok';
      tick += 11_000;
      await get('/api/backend/kds/board');
      await settle();
      expect(selector.source()).toBe('local');

      const board = await get('/api/backend/kds/board');
      expect(board.headers['x-kds-source']).toBe('local');
      const named = board.json().orders as Array<{ orderId: string; tableName: string | null }>;
      expect(named.find((o) => o.orderId === 'order-t')?.tableName).toBe('Terasa 4');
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
        syncFailed: false,
        syncFailedReason: null,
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

    it("another tenant's screen changes nothing here: forwarded as itself while the cloud answers, refused without it", async () => {
      const up = await bump('item-1', undefined, otherTenant);
      expect(up.json()).toEqual({ from: 'cloud-bump' }); // the cloud decides, as that terminal
      expect(cloudPatches()[0].headers['x-terminal-id']).toBe('cloud-kds-b');
      expect(db.prepare(`SELECT status FROM local_kds_items`).all()).toEqual([
        { status: 'queued' },
      ]);

      cloud.mode = 'down';
      const down = await bump('item-1', undefined, otherTenant);
      expect(down.statusCode).toBe(504); // sent, no answer: result unknown, never a 403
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

  describe('an item this gateway has no row for (QR, pickup, sent before the upgrade)', () => {
    it('is forwarded to the cloud as the terminal, and the cloud answer is returned as it is', async () => {
      const res = await bump('cloud-item', { orderId: 'cloud-order', toStatus: 'ready' });
      expect(res.statusCode).toBe(200);
      expect(res.json()).toEqual({ from: 'cloud-bump' });
      expect(res.headers['x-kds-source']).toBe('cloud');
      const seen = cloudPatches();
      expect(seen).toHaveLength(1);
      expect(seen[0].url).toBe('/api/v1/kds/items/cloud-item/bump');
      expect(JSON.parse(seen[0].body)).toEqual({ orderId: 'cloud-order', toStatus: 'ready' });
      expect(seen[0].headers['x-device-id']).toBe('gateway-1');
      expect(seen[0].headers['x-terminal-id']).toBe('cloud-kds-1');
      expect(outbox()).toHaveLength(0); // never queued locally: the cloud has it
    });

    it("a cloud refusal comes back as the cloud's, not as success", async () => {
      cloud.mode = 'forbidden';
      const res = await bump('cloud-item', { orderId: 'cloud-order', toStatus: 'ready' });
      expect(res.statusCode).toBe(403);
    });

    it('with the cloud down it is an honest 504 result-unknown, never a success, a fake 404 or a 403', async () => {
      cloud.mode = 'down';
      const res = await bump('cloud-item', { orderId: 'cloud-order', toStatus: 'ready' });
      expect(res.statusCode).toBe(504);
      expect(res.json()).toMatchObject({ code: 'KDS_BUMP_RESULT_UNKNOWN', refreshBoard: true });
      expect(outbox()).toHaveLength(0);
    });

    it('a SLOW cloud that applies the bump after the gateway gave up is never reported as 403/503', async () => {
      await app.close();
      await build();
      cloud.mode = 'slow';
      // The gateway's give-up moment is the test's to choose: it fires only once the cloud has the
      // PATCH (a real 100 ms timer can expire before the request is even sent on a loaded runner).
      const giveUp = new AbortController();
      const timeoutSpy = vi.spyOn(AbortSignal, 'timeout').mockReturnValue(giveUp.signal);
      let res;
      try {
        const pending = bump('cloud-item', { orderId: 'cloud-order', toStatus: 'ready' });
        await vi.waitFor(() => expect(cloudPatches()).toHaveLength(1), { timeout: 10_000 });
        giveUp.abort(new DOMException('The operation timed out.', 'TimeoutError'));
        res = await pending;
      } finally {
        timeoutSpy.mockRestore();
      }
      cloud.releaseBump(); // only now does the cloud answer: the gateway has already given up
      expect(cloudPatches()).toHaveLength(1); // the cloud did get it (and applies it)
      expect(res.statusCode).toBe(504);
      expect(res.statusCode).not.toBe(403);
      expect(res.json()).toMatchObject({ code: 'KDS_BUMP_RESULT_UNKNOWN', refreshBoard: true });
      expect(res.json().message).toMatch(/Osvežite tablu/);
      expect(outbox()).toHaveLength(0); // not queued: it is the cloud's item

      // Within the longer window the same slow answer is simply the cloud's answer.
      await app.close();
      await build();
      const ok = await bump('cloud-item', { orderId: 'cloud-order', toStatus: 'ready' });
      expect(ok.statusCode).toBe(200);
      expect(ok.json()).toEqual({ from: 'cloud-bump' });
    });

    it('a known item is still answered here and never forwarded', async () => {
      const res = await bump('item-1');
      expect(res.statusCode).toBe(202);
      expect(cloudPatches()).toHaveLength(0);
    });

    it('a known item under the wrong order id is a 404 from here, not forwarded', async () => {
      const res = await bump('item-1', { orderId: 'order-other', toStatus: 'ready' });
      expect(res.statusCode).toBe(404);
      expect(cloudPatches()).toHaveLength(0);
    });

    it('under a real expiry it is still NEW (402), and nothing reaches the cloud', async () => {
      licence = { isLocked: true, reasonCode: 'ENTITLEMENT_EXPIRED', plainExpiry: true };
      const res = await bump('cloud-item', { orderId: 'cloud-order', toStatus: 'ready' });
      expect(res.statusCode).toBe(402);
      expect(cloudPatches()).toHaveLength(0);
    });
  });

  describe('who may bump (the local path is never more permissive than the cloud)', () => {
    const session = { cookie: 'tenant_access_token=abc; theme=dark' };
    const bearer = { authorization: 'Bearer abc' };

    it.each([
      ['a session cookie', session],
      ['a bearer token', bearer],
    ])(
      '%s: judged by the cloud, which sees it; the local queue is not used',
      async (_n, headers) => {
        const res = await bump('item-1', undefined, screen, headers);
        expect(res.json()).toEqual({ from: 'cloud-bump' });
        expect(cloudPatches()).toHaveLength(1);
        expect(cloudPatches()[0].headers).toMatchObject(
          'cookie' in headers
            ? { cookie: headers.cookie }
            : { authorization: headers.authorization }
        );
        expect(outbox()).toHaveLength(0);
      }
    );

    it('an employee the cloud refuses (no kds.bump_ticket) stays refused, the item unchanged', async () => {
      cloud.mode = 'forbidden';
      const res = await bump('item-1', undefined, screen, session);
      expect(res.statusCode).toBe(403);
      expect(outbox()).toHaveLength(0);
      expect(db.prepare(`SELECT status FROM local_kds_items`).all()).toEqual([
        { status: 'queued' },
      ]);
    });

    it.each([
      ['a session cookie', session],
      ['a bearer token', bearer],
    ])(
      'with the cloud down, %s is not allowed on the terminal alone: 504 result unknown, not a 403',
      async (_n, headers) => {
        cloud.mode = 'down';
        const res = await bump('item-1', undefined, screen, headers);
        expect(res.statusCode).toBe(504);
        expect(res.json()).toMatchObject({ code: 'KDS_BUMP_RESULT_UNKNOWN', refreshBoard: true });
        expect(outbox()).toHaveLength(0);
        expect(db.prepare(`SELECT status FROM local_kds_items`).all()).toEqual([
          { status: 'queued' },
        ]);
      }
    );

    it('a terminal with no employee session, and a cookie that is not a session, bump locally', async () => {
      cloud.mode = 'down';
      const res = await bump('item-1', undefined, screen, { cookie: 'theme=dark; lang=sr' });
      expect(res.statusCode).toBe(202);
    });
  });

  describe('the station filter (kds-web asks by UUID, local rows carry the code)', () => {
    const STATION = '3f2b8f8e-52f6-4d38-a4f6-0c4a5f7f0a11';
    const board = (id: string) => get(`/api/backend/kds/board?stationId=${id}`);
    const itemIds = (res: { json: () => any }) =>
      res
        .json()
        .orders.flatMap((o: any) => [...o.items, ...o.readyItems])
        .map((i: any) => i.id)
        .sort();

    beforeEach(() => {
      const orders = new LocalOrderService(db, logger, {
        now: () => new Date('2026-12-22T10:00:00.000Z'),
      });
      orders.createOrder({
        id: 'order-2',
        tenantId: 'tenant-a',
        locationId: 'loc-a',
        type: 'dine_in',
        currency: 'RSD',
        businessDate: '2026-12-22',
      });
      orders.addItem('order-2', {
        id: 'item-bar',
        productName: 'Cedevita',
        quantity: 1,
        unitPriceMinor: 20000,
        kitchenStation: 'bar',
      });
      orders.sendToKitchen('order-2');
    });

    it('once the cloud has answered for that UUID, the local board filters by its code', async () => {
      await board(STATION); // the cloud answers and says: this UUID is "grill"
      selector.report(false);
      selector.report(false); // the cloud goes away
      cloud.mode = 'down';

      const res = await board(STATION);
      expect(res.headers['x-kds-source']).toBe('local');
      expect(itemIds(res)).toEqual(['item-1']); // not the bar item, and not an empty board
      expect(res.json()).toMatchObject({
        stationFilter: 'applied',
        station: { id: STATION, code: 'grill' },
      });
    });

    it('an UNKNOWN UUID never empties the board: every routed local item, flagged as unresolved', async () => {
      selector.report(false);
      selector.report(false);
      cloud.mode = 'down';

      const res = await board(STATION);
      expect(itemIds(res)).toEqual(['item-1', 'item-bar']);
      expect(res.json()).toMatchObject({ stationFilter: 'unresolved' });
    });

    it('a station given as a code still filters by the code', async () => {
      selector.report(false);
      selector.report(false);
      const res = await board('bar');
      expect(itemIds(res)).toEqual(['item-bar']);
      expect(res.json()).toMatchObject({ stationFilter: 'applied' });
    });

    it('keeps two stations apart, each by its own UUID', async () => {
      cloud.stationCode = 'grill';
      await get(`/api/backend/kds/board?stationId=${STATION}`);
      const other = '9d1c1f0e-0000-4000-8000-000000000001';
      cloud.stationCode = 'bar';
      await get(`/api/backend/kds/board?stationId=${other}`);
      selector.report(false);
      selector.report(false);
      cloud.mode = 'down';
      expect(itemIds(await board(STATION))).toEqual(['item-1']);
      expect(itemIds(await board(other))).toEqual(['item-bar']);
    });

    it('an item the till sent WITHOUT a station shows on every filtered board, flagged; another station stays out', async () => {
      const orders = new LocalOrderService(db, logger, {
        now: () => new Date('2026-12-22T10:00:00.000Z'),
      });
      orders.createOrder({
        id: 'order-3',
        tenantId: 'tenant-a',
        locationId: 'loc-a',
        type: 'dine_in',
        currency: 'RSD',
        businessDate: '2026-12-22',
      });
      // No kitchenStation at all: this is what a till that does not send one produces.
      orders.addItem('order-3', {
        id: 'item-loose',
        productName: 'Hleb',
        quantity: 1,
        unitPriceMinor: 1000,
      });
      orders.sendToKitchen('order-3');
      selector.report(false);
      selector.report(false);
      cloud.mode = 'down';

      const bar = await board('bar');
      expect(itemIds(bar)).toEqual(['item-bar', 'item-loose']); // grill's item-1 is not here
      expect(bar.json()).toMatchObject({ unroutedCount: 1, otherStationCount: 1 });
      const loose = bar
        .json()
        .orders.flatMap((o: any) => o.items)
        .find((i: any) => i.id === 'item-loose');
      expect(loose).toMatchObject({ kitchenStation: null, unrouted: true });
      expect(itemIds(await board('grill'))).toEqual(['item-1', 'item-loose']);
      expect(itemIds(await get('/api/backend/kds/board'))).toEqual([
        'item-1',
        'item-bar',
        'item-loose',
      ]);
    });
  });

  describe('the cloud board is laid over with local bumps the cloud has not heard', () => {
    const cloudItem = (id: string, status: string) => ({
      id,
      productName: id,
      status,
      kitchenStation: 'grill',
      pendingSync: false,
    });
    beforeEach(() => {
      cloud.board = {
        orders: [
          {
            orderId: 'order-1',
            items: [cloudItem('item-1', 'sent'), cloudItem('item-2', 'sent')],
            readyItems: [],
          },
        ],
      };
    });
    const first = async () =>
      (await get('/api/backend/kds/board?stationId=grill')).json().orders[0];

    it('shows the status the screen just set, marked pending, instead of jumping back', async () => {
      await bump('item-1', { orderId: 'order-1', toStatus: 'preparing' });
      const order = await first();
      expect(order.items.find((i: any) => i.id === 'item-1')).toMatchObject({
        status: 'preparing',
        pendingSync: true,
        revision: 2,
      });
      // The rest of the cloud's answer is untouched.
      expect(order.items.find((i: any) => i.id === 'item-2')).toEqual(cloudItem('item-2', 'sent'));
    });

    it('moves an item that is ready locally into the recall lane', async () => {
      await bump('item-1', { orderId: 'order-1', toStatus: 'ready' });
      const order = await first();
      expect(order.items.map((i: any) => i.id)).toEqual(['item-2']);
      expect(order.readyItems).toHaveLength(1);
      expect(order.readyItems[0]).toMatchObject({
        id: 'item-1',
        status: 'ready',
        pendingSync: true,
        readyAt: '2026-12-22T10:00:00.000Z',
      });
    });

    it('never moves an item backwards, and drops the overlay once the cloud has acknowledged', async () => {
      await bump('item-1', { orderId: 'order-1', toStatus: 'preparing' });
      cloud.board = { orders: [{ orderId: 'order-1', items: [cloudItem('item-1', 'preparing')] }] };
      expect((await first()).items[0]).toMatchObject({ status: 'preparing', pendingSync: false });

      db.prepare(`UPDATE local_kds_items SET pending_sync = 0`).run(); // answered
      cloud.board = { orders: [{ orderId: 'order-1', items: [cloudItem('item-1', 'sent')] }] };
      expect((await first()).items[0]).toMatchObject({ status: 'sent', pendingSync: false });
    });

    it('also applies to the last good board shown after one failed request', async () => {
      await get('/api/backend/kds/board?stationId=grill');
      await bump('item-1', { orderId: 'order-1', toStatus: 'preparing' });
      cloud.mode = 'down';
      const res = await get('/api/backend/kds/board?stationId=grill');
      expect(res.headers['x-kds-source']).toBe('cloud-stale');
      expect(res.json().orders[0].items[0]).toMatchObject({
        status: 'preparing',
        pendingSync: true,
      });
    });
  });

  describe('a bump the cloud rejected, on the board served from the cloud', () => {
    const cloudItem = (id: string, status: string) => ({
      id,
      productName: id,
      status,
      kitchenStation: 'grill',
      pendingSync: false,
    });
    const hooks = () =>
      createKdsSyncHooks({
        db,
        logger,
        cloudOrders: { snapshot: async () => ({ items: [] }) } as any,
      });
    /** The cloud answers the item's latest bump through the real hook, as the worker would. */
    const answer = (itemId: string, outcome: 'rejected' | 'delivered') => {
      const row = db
        .prepare(`SELECT id FROM kds_bump_log WHERE item_id = ? ORDER BY new_revision DESC LIMIT 1`)
        .get(itemId) as { id: string };
      // The worker dead-letters a refused row before it tells the hook (rejectPermanently).
      if (outcome === 'rejected') {
        db.prepare(`UPDATE outbox SET dead_lettered_at = datetime('now') WHERE id = ?`).run(row.id);
      }
      hooks().onSyncAnswer({
        eventId: row.id,
        eventType: KDS_BUMP_EVENT_TYPE,
        aggregateType: 'order',
        aggregateId: 'order-1',
        payload: {},
        status: outcome === 'rejected' ? 'rejected' : 'accepted',
        reason: outcome === 'rejected' ? 'item_cancelled' : undefined,
        snapshotRequired: false,
        outcome,
      });
    };
    const BOARD = '/api/backend/kds/board?stationId=grill';
    const items = async (res?: Awaited<ReturnType<typeof get>>) => {
      const order = (res ?? (await get(BOARD))).json().orders[0];
      return [...order.items, ...(order.readyItems ?? [])] as any[];
    };
    beforeEach(() => {
      cloud.board = {
        orders: [{ orderId: 'order-1', items: [cloudItem('item-1', 'sent')], readyItems: [] }],
      };
    });

    it('flags the item with the reason while the cloud still shows an older status', async () => {
      await bump('item-1', { orderId: 'order-1', toStatus: 'preparing' });
      answer('item-1', 'rejected');
      const [item] = await items();
      expect(item).toMatchObject({
        id: 'item-1',
        status: 'sent', // the cloud's own status is not rewritten
        syncFailed: true,
        syncFailedReason: 'item_cancelled',
      });
    });

    it('leaves the item byte-identical when nothing failed, or the cloud has caught up', async () => {
      expect(await items()).toEqual([cloudItem('item-1', 'sent')]);
      await bump('item-1', { orderId: 'order-1', toStatus: 'preparing' });
      answer('item-1', 'rejected');
      cloud.board = {
        orders: [{ orderId: 'order-1', items: [cloudItem('item-1', 'preparing')], readyItems: [] }],
      };
      expect(await items()).toEqual([cloudItem('item-1', 'preparing')]);
    });

    it('clears when a newer bump of the item exists', async () => {
      await bump('item-1', { orderId: 'order-1', toStatus: 'preparing' });
      answer('item-1', 'rejected');
      await bump('item-1', { orderId: 'order-1', toStatus: 'ready' });
      expect((await items())[0].syncFailed).toBeUndefined(); // pending overlay, not a failure
      answer('item-1', 'delivered');
      expect((await items())[0].syncFailed).toBeUndefined();
    });

    it('a new tap of the rejected item answers syncFailed false in the same response, and on the board', async () => {
      await bump('item-1', { orderId: 'order-1', toStatus: 'preparing' });
      answer('item-1', 'rejected');
      expect((await items())[0].syncFailed).toBe(true);

      // The same status again is a new event once the cloud has answered the earlier one.
      const res = await bump('item-1', { orderId: 'order-1', toStatus: 'preparing' });
      expect(res.statusCode).toBe(202);
      expect(res.json()).toMatchObject({ syncFailed: false, syncFailedReason: null });
      expect((await items())[0].syncFailed).toBeUndefined();
      // The local board agrees.
      cloud.mode = 'down';
      await get(BOARD);
      const local = await get(BOARD);
      expect(local.headers['x-kds-source']).toBe('local');
      expect((await items(local))[0]).toMatchObject({ syncFailed: false, syncFailedReason: null });
    });

    it('also shows on the last good board served after one failed request', async () => {
      await get(BOARD);
      await bump('item-1', { orderId: 'order-1', toStatus: 'preparing' });
      answer('item-1', 'rejected');
      cloud.mode = 'down';
      const res = await get(BOARD);
      expect(res.headers['x-kds-source']).toBe('cloud-stale');
      expect((await items(res))[0]).toMatchObject({ syncFailed: true });
    });
  });

  describe('the bump timeout', () => {
    it('defaults to 8 s, below the 10 s kds-web waits for the gateway', async () => {
      const spy = vi.spyOn(AbortSignal, 'timeout');
      try {
        // An item this gateway has no row for is forwarded to the cloud as the terminal.
        const res = await bump('item-unknown', { orderId: 'order-x', toStatus: 'preparing' });
        expect(res.headers['x-kds-source']).toBe('cloud');
        expect(spy.mock.calls.map((c) => c[0])).toContain(8000);
        expect(spy.mock.calls.map((c) => c[0])).not.toContain(10_000);
      } finally {
        spy.mockRestore();
      }
    });
  });

  describe('table names on the local board', () => {
    const BOARD = '/api/backend/kds/board?stationId=grill';
    const sendTableOrder = () => {
      const orders = new LocalOrderService(db, logger, {
        now: () => new Date('2026-12-22T10:00:00.000Z'),
      });
      orders.createOrder({
        id: 'order-t',
        tenantId: 'tenant-a',
        locationId: 'loc-a',
        tableId: 'table-9',
        businessDate: '2026-12-22',
      });
      orders.addItem('order-t', {
        id: 'item-t',
        productName: 'Gulas',
        quantity: 1,
        unitPriceMinor: 900,
        kitchenStation: 'grill',
      });
      orders.sendToKitchen('order-t');
    };
    const cloudOrder = (tableName: string | null) => ({
      orderId: 'order-t',
      tableId: 'table-9',
      tableName,
      items: [],
      readyItems: [],
    });
    const localBoard = async () => {
      cloud.mode = 'down';
      await get(BOARD);
      const res = await get(BOARD);
      expect(res.headers['x-kds-source']).toBe('local');
      return res.json().orders as Array<{ orderId: string; tableName: string | null }>;
    };

    it('carries the name the cloud board gave that table, instead of null (kds-web would print "Sto <guests>")', async () => {
      sendTableOrder();
      cloud.board = { orders: [cloudOrder('Terasa 4')] };
      await get(BOARD); // the cloud answers once: the table name is learned from it
      const orders = await localBoard();
      expect(orders.find((o) => o.orderId === 'order-t')?.tableName).toBe('Terasa 4');
      // An order without a table has no name to borrow.
      expect(orders.find((o) => o.orderId === 'order-1')?.tableName).toBeNull();
    });

    it("stays null for a table the cloud has never named, and never borrows another tenant's name", async () => {
      sendTableOrder();
      cloud.board = { orders: [cloudOrder('Tudji sto')] };
      await get(BOARD, otherTenant); // tenant-b's screen: same table id, another business
      const orders = await localBoard();
      expect(orders.find((o) => o.orderId === 'order-t')?.tableName).toBeNull();
    });
  });

  describe('the cloud board is mirrored while the cloud answers (orders the gateway never sent)', () => {
    const BOARD = '/api/backend/kds/board?stationId=grill';
    let nowIso: string;
    const cloudItem = (id: string, status = 'sent') => ({
      id,
      productName: `Jelo ${id}`,
      variantName: null,
      quantity: 2,
      status,
      kitchenStation: 'grill',
      note: 'bez luka',
      seatNumber: null,
      course: null,
      displayOrder: 1,
      sentAt: '2026-12-22T09:55:00.000Z',
      elapsedSeconds: 300,
      slaState: 'warning',
      modifiers: [{ id: 'm1', name: 'Kajmak', quantity: 1, priceDeltaMinor: 100 }],
    });
    // The cloud's order_number is an integer column: it arrives as a JSON number.
    const cloudOrder = (id: string, number: number, items: unknown[]) => ({
      orderId: id,
      orderNumber: number,
      status: 'in_progress',
      type: 'dine_in',
      guestCount: 2,
      tableId: `table-${number}`,
      tableName: `Sto ${number}`,
      areaName: 'Basta',
      note: null,
      openedAt: '2026-12-22T09:55:00.000Z',
      elapsedSeconds: 300,
      slaState: 'ok',
      guestName: 'Petar Petrovic',
      items,
      readyItems: [],
    });
    const qrBoard = () => [
      cloudOrder('qr-1', 61, [cloudItem('qi-1')]),
      cloudOrder('qr-2', 62, [cloudItem('qi-2', 'preparing')]),
    ];
    /** Two failures in a row: the outage, per the selector's rule. */
    const cloudGoesDown = async (url = BOARD, who = screen) => {
      cloud.mode = 'down';
      await get(url, who);
      return get(url, who);
    };

    beforeEach(async () => {
      nowIso = '2026-12-22T10:00:00.000Z';
      await app.close();
      kds = new LocalKdsService(db, logger, { now: () => new Date(nowIso) });
      await build();
    });

    it('the cloud goes down after a live board answer: both orders stay on the local board, with the sync time', async () => {
      cloud.board = { orders: qrBoard() };
      const live = await get(BOARD);
      expect(live.headers['x-kds-source']).toBe('cloud');

      const local = await cloudGoesDown();
      expect(local.headers['x-kds-source']).toBe('local');
      const body = local.json();
      expect(body).toMatchObject({
        source: 'local',
        lastSyncedAt: '2026-12-22T10:00:00.000Z',
        mirrorEmpty: false,
      });
      const byId = new Map<string, any>(body.orders.map((o: any) => [o.orderId, o]));
      expect([...byId.keys()].sort()).toEqual(['order-1', 'qr-1', 'qr-2']);
      expect(byId.get('qr-1')).toMatchObject({
        orderNumber: 61,
        tableName: 'Sto 61',
        mirrored: true,
        localOnly: false,
      });
      expect(byId.get('qr-1').items[0]).toMatchObject({
        id: 'qi-1',
        productName: 'Jelo qi-1',
        status: 'sent',
        note: 'bez luka',
        modifiers: [{ name: 'Kajmak' }],
      });
      expect(byId.get('qr-2').items[0]).toMatchObject({ id: 'qi-2', status: 'preparing' });
      expect(JSON.stringify(body)).not.toContain('Petar'); // no guest data from the answer
    });

    it('live probe: 2 orders / 4 items still open since yesterday survive the outage (state AND rows)', async () => {
      // A kitchen ticket nobody bumped is still on the cloud board a day later; the copy of it was
      // cut by sent_at, which left a synced-but-empty mirror: "Nema aktivnih narudžbi".
      const STATION = '/api/backend/kds/board?stationId=2943fda2-625d-4c51-9b03-6bdd2dd53587';
      // 37 h before the test clock (2026-12-22T10:00Z): past the old 12 h cut and past a day, so a
      // boundary value cannot let an age cut through. (22:00 the evening before was exactly 12 h.)
      const SENT = '2026-12-20T21:00:00.000Z';
      const old = (id: string, status = 'sent') => ({ ...cloudItem(id, status), sentAt: SENT });
      cloud.board = {
        orders: [
          { ...cloudOrder('qr-1', 61, [old('a'), old('b')]), openedAt: SENT },
          { ...cloudOrder('qr-2', 62, [old('c'), old('d')]), openedAt: SENT },
        ],
      };
      expect((await get(STATION)).headers['x-kds-source']).toBe('cloud');

      const local = await cloudGoesDown(STATION);
      expect(local.headers['x-kds-source']).toBe('local');
      const mirrored = local.json().orders.filter((o: any) => o.mirrored);
      expect(mirrored.map((o: any) => o.orderNumber).sort()).toEqual([61, 62]);
      expect(mirrored.flatMap((o: any) => o.items)).toHaveLength(4);
    });

    it('an item sent through the gateway and still open 25 h later stays on the local board once, from the local row', async () => {
      // item-1 (grill) was sent at 10:00 on the 22nd by the till behind this gateway. The cloud board
      // lists it too (it syncs), and nobody bumped it. The local row used to be cut at 12 h, and the
      // mirror copy of it is left out because a local row exists: the item was on neither.
      cloud.board = {
        orders: [cloudOrder('order-1', 60, [{ ...cloudItem('item-1'), sentAt: nowIso }])],
      };
      nowIso = '2026-12-23T09:00:00.000Z';
      expect((await get(BOARD)).headers['x-kds-source']).toBe('cloud'); // a fresh copy, 23 h on

      nowIso = '2026-12-23T11:00:00.000Z'; // 25 h after the send
      const local = await cloudGoesDown();
      expect(local.headers['x-kds-source']).toBe('local');
      const shown = local
        .json()
        .orders.flatMap((o: any) => o.items)
        .filter((i: any) => i.id === 'item-1');
      expect(shown).toHaveLength(1);
      expect(shown[0]).toMatchObject({ status: 'sent', elapsedSeconds: 25 * 3600, slaState: 'ok' });
      expect(shown[0].mirrored).toBeUndefined();
    });

    it('the probe in local mode mirrors too, so the copy follows a cloud that is back before the screen switches', async () => {
      await cloudGoesDown(); // mirrorEmpty so far for the grill board; order-1 is local
      cloud.board = { orders: qrBoard() };
      cloud.mode = 'ok';
      tick += 11_000;
      await get(BOARD); // local answer + a background probe that carries the cloud's board
      await settle();
      cloud.mode = 'down';
      const local = await get(BOARD);
      expect(local.headers['x-kds-source']).toBe('local');
      expect(local.json().orders.map((o: any) => o.orderId)).toContain('qr-1');
      expect(local.json().lastSyncedAt).toBe('2026-12-22T10:00:00.000Z');
    });

    it('a restart of the gateway (same SQLite file, new app) keeps the mirrored orders', async () => {
      cloud.board = { orders: qrBoard() };
      await get(BOARD);
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kds-restart-'));
      const file = path.join(dir, 'gateway.db');
      try {
        await db.backup(file);
        await app.close();
        db.close();
        db = new Database(file); // the process started again over the same file
        runMigrations(db);
        kds = new LocalKdsService(db, logger, { now: () => new Date('2026-12-22T10:01:00.000Z') });
        selector = new KdsSourceSelector({ now: () => tick, probeIntervalMs: 10_000 });
        await build();

        const local = await cloudGoesDown();
        expect(local.headers['x-kds-source']).toBe('local');
        expect(local.json().orders.map((o: any) => o.orderId)).toEqual(
          expect.arrayContaining(['qr-1', 'qr-2'])
        );
        expect(local.json().lastSyncedAt).toBe('2026-12-22T10:00:00.000Z');
      } finally {
        await app.close();
        db.close();
        db = new Database(':memory:'); // for afterEach
        fs.rmSync(dir, { recursive: true, force: true });
      }
    });

    describe('a 401 from the cloud', () => {
      const mirroredIds = async () =>
        (await cloudGoesDown()).json().orders.map((o: any) => o.orderId);

      it('on a request with no employee session the terminal is refused: its copy is deleted', async () => {
        cloud.board = { orders: qrBoard() };
        await get(BOARD);
        cloud.mode = 'revoked';
        expect((await get(BOARD)).statusCode).toBe(401);
        // The cloud then cannot be asked: the refusal is repeated, the local board is not given.
        const again = await cloudGoesDown();
        expect(again.statusCode).toBe(401);
        expect(again.json().orders).toBeUndefined();
        expect(db.prepare('SELECT COUNT(*) AS c FROM kds_cloud_mirror_state').get()).toEqual({
          c: 0,
        });
      });

      it.each([
        ['a bearer employee session', { authorization: 'Bearer expired' }],
        ['a session cookie', { cookie: 'tenant_access_token=expired' }],
      ])('on %s the login expired, not the terminal: the copy is kept', async (_n, extra) => {
        cloud.board = { orders: qrBoard() };
        await get(BOARD);
        cloud.mode = 'revoked';
        expect((await get(BOARD, { ...screen, ...extra })).statusCode).toBe(401);
        expect(await mirroredIds()).toEqual(expect.arrayContaining(['qr-1', 'qr-2']));
      });
    });

    it('mirrorEmpty: a screen the gateway never saw the cloud board of, with nothing local, is not "quiet"', async () => {
      db.exec('DELETE FROM local_kds_items');
      const local = await cloudGoesDown();
      expect(local.json()).toMatchObject({
        orders: [],
        lastSyncedAt: null,
        mirrorEmpty: true,
        source: 'local',
      });
    });

    it('an empty cloud board that WAS mirrored is quiet: mirrorEmpty false, with the time', async () => {
      db.exec('DELETE FROM local_kds_items');
      cloud.board = { orders: [] };
      await get(BOARD);
      const local = await cloudGoesDown();
      expect(local.json()).toMatchObject({
        orders: [],
        lastSyncedAt: '2026-12-22T10:00:00.000Z',
        mirrorEmpty: false,
      });
    });

    it('lastSyncedAt is the LAST good answer: it moves on a new one and not on a failed one', async () => {
      cloud.board = { orders: qrBoard() };
      await get(BOARD);
      nowIso = '2026-12-22T10:07:00.000Z';
      cloud.mode = 'unavailable';
      await get(BOARD);
      cloud.mode = 'ok';
      await get(BOARD);
      expect((await cloudGoesDown()).json().lastSyncedAt).toBe('2026-12-22T10:07:00.000Z');
      nowIso = '2026-12-22T10:30:00.000Z';
      expect((await get(BOARD)).json().lastSyncedAt).toBe('2026-12-22T10:07:00.000Z');
    });

    it('is per screen query: the unfiltered board and a station board are separate copies', async () => {
      cloud.board = { orders: qrBoard() };
      await get(BOARD); // only the grill board was ever mirrored
      const all = await cloudGoesDown('/api/backend/kds/board');
      expect(all.json().orders.map((o: any) => o.orderId)).not.toContain('qr-1');
      expect(all.json().lastSyncedAt).toBeNull();
    });

    it("never leaks across tenants: tenant-b's screen sees none of tenant-a's mirrored orders, and the reverse", async () => {
      cloud.board = { orders: qrBoard() };
      await get(BOARD); // tenant-a mirrored
      cloud.board = { orders: [cloudOrder('b-1', 77, [cloudItem('bi-1')])] };
      await get(BOARD, otherTenant); // tenant-b mirrored, a different board

      const b = await cloudGoesDown(BOARD, otherTenant);
      expect(b.json().orders.map((o: any) => o.orderId)).toEqual(['b-1']);
      const a = await get(BOARD);
      const aIds = a.json().orders.map((o: any) => o.orderId);
      expect(aIds).toEqual(expect.arrayContaining(['qr-1', 'qr-2']));
      expect(aIds).not.toContain('b-1');
    });

    it('a local row wins: an item bumped here is not overwritten by the cloud copy that still says sent', async () => {
      const res = await bump('item-1', { orderId: 'order-1', toStatus: 'preparing' });
      expect(res.statusCode).toBe(202);
      cloud.board = {
        orders: [cloudOrder('order-1', 50, [cloudItem('item-1', 'sent')]), ...qrBoard()],
      };
      await get(BOARD); // the cloud has not heard the bump yet
      const local = await cloudGoesDown();
      const order1 = local.json().orders.filter((o: any) => o.orderId === 'order-1');
      expect(order1).toHaveLength(1); // one order, not the local one plus a mirrored twin
      const items = [...order1[0].items, ...order1[0].readyItems].filter(
        (i: any) => i.id === 'item-1'
      );
      expect(items).toHaveLength(1);
      expect(items[0]).toMatchObject({ status: 'preparing', pendingSync: true });
      expect(items[0].mirrored).toBeUndefined();
      expect(db.prepare('SELECT status, pending_sync FROM local_kds_items').get()).toEqual({
        status: 'preparing',
        pending_sync: 1,
      });
    });

    describe('licence applies to mirrored data exactly as to local rows', () => {
      beforeEach(async () => {
        cloud.board = { orders: qrBoard() };
        await get(BOARD);
      });

      it.each(['ENTITLEMENT_SUSPENDED', 'INSTALLATION_REVOKED', 'CLOCK_TAMPER_SUSPECTED'])(
        '%s: 423 and no mirrored order in the answer',
        async (reasonCode) => {
          // The outage first, so the local board WOULD serve the mirrored orders; then the lock.
          expect((await cloudGoesDown()).json().orders.map((o: any) => o.orderId)).toContain(
            'qr-1'
          );
          licence = { isLocked: true, reasonCode };
          const res = await get(BOARD);
          expect(res.statusCode).toBe(423);
          expect(JSON.stringify(res.json())).not.toContain('qr-1');
        }
      );

      it('a plain expiry keeps the kitchen reading, mirrored orders included', async () => {
        licence = { isLocked: true, reasonCode: 'ENTITLEMENT_EXPIRED', plainExpiry: true };
        const res = await get(BOARD);
        expect(res.statusCode).toBe(200);
        expect(res.json()).toMatchObject({ source: 'local', licenceLock: 'expired' });
        expect(res.json().orders.map((o: any) => o.orderId)).toEqual(
          expect.arrayContaining(['qr-1', 'qr-2'])
        );
      });
    });

    // The offline path has its own file: kds-mirror-offline-bump.test.ts.
    describe('a bump on a mirrored item', () => {
      it('without the cloud it is queued as an event and shown as not yet sent, nothing forwarded', async () => {
        cloud.board = { orders: qrBoard() };
        await get(BOARD);
        await cloudGoesDown();
        const sent = cloud.seen.length;
        const res = await bump('qi-1', { orderId: 'qr-1', toStatus: 'preparing' });
        expect(res.statusCode).toBe(202);
        expect(res.json()).toMatchObject({ status: 'preparing', pendingSync: true });
        expect(outbox()).toHaveLength(1);
        expect(cloud.seen.length).toBe(sent); // nothing was forwarded to a dead cloud
        const after = await get(BOARD);
        const qr1 = after.json().orders.find((o: any) => o.orderId === 'qr-1');
        expect(qr1.items[0]).toMatchObject({ id: 'qi-1', status: 'preparing', pendingSync: true });
      });

      it('with the cloud answering it still goes to the cloud, as before', async () => {
        cloud.board = { orders: qrBoard() };
        await get(BOARD);
        const res = await bump('qi-1', { orderId: 'qr-1', toStatus: 'preparing' });
        expect(res.statusCode).toBe(200);
        expect(res.json()).toEqual({ from: 'cloud-bump' });
        expect(cloudPatches()).toHaveLength(1);
        expect(outbox()).toHaveLength(0);
      });

      it('a local item is still bumped here in the outage', async () => {
        cloud.board = { orders: qrBoard() };
        await get(BOARD);
        await cloudGoesDown();
        expect((await bump('item-1')).statusCode).toBe(202);
        expect(outbox()).toHaveLength(1);
      });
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
