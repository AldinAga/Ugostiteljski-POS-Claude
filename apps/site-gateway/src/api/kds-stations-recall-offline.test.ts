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
import { registerCloudProxy } from './cloud-proxy.js';

/**
 * Phase 3 of the offline kitchen (docs/superpowers/specs/2026-12-23-kds-offline-phase3-stations-recall.md):
 * the station list from a cache while the cloud is away, and a recall that is never done on the
 * gateway: forwarded only when the cloud is reachable and nothing for the item waits in the queue,
 * otherwise 409 KDS_RECALL_NEEDS_CLOUD and nothing changes. Real proxy, real device auth, real
 * SQLite; only the cloud is a fake HTTP server that counts what reaches it.
 */

const LAN_HOST = '192.168.1.50:3100';
const ORIGIN = `http://${LAN_HOST}`;
const NOW_ISO = '2026-12-23T10:00:00.000Z';
const logger = { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} } as any;

const ORDER = '11111111-1111-4111-8111-111111111111';
const ITEM = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';

const STATION = {
  id: 'st-1',
  tenantId: 'tenant-a',
  locationId: 'loc-a',
  code: 'grill',
  name: 'Roštilj',
  displayOrder: 1,
  settings: { slaWarningSeconds: 300 },
  isActive: true,
  createdAt: '2026-12-01T00:00:00.000Z',
  updatedAt: '2026-12-02T00:00:00.000Z',
};
const INACTIVE = { ...STATION, id: 'st-2', code: 'old', name: 'Stara', isActive: false };

describe('offline kitchen, phase 3: station list and recall', () => {
  let db: Database.Database;
  let app: FastifyInstance;
  let server: http.Server;
  let cloudUrl: string;
  let mode: 'ok' | 'down' | 'bad502' | 'notlist' | 'refuse401' | 'refuse404';
  let stationGets: number;
  let recallPatches: number;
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

  const stations = (query = '', who = screen) =>
    app.inject({
      method: 'GET',
      url: `/api/backend/kds/stations${query}`,
      headers: { host: LAN_HOST, ...who },
    });
  const recall = (who = screen, itemId = ITEM) =>
    app.inject({
      method: 'PATCH',
      url: `/api/backend/kds/items/${itemId}/recall`,
      headers: { host: LAN_HOST, origin: ORIGIN, ...who },
      payload: { orderId: ORDER },
    });

  /** The cloud is judged unreachable by the screen's selector: no request is made on its behalf. */
  function cloudKnownDown() {
    mode = 'down';
    selector.report(false);
    selector.report(false);
    selector.shouldProbe(); // use up the one probe
  }

  function seedLocalItem(
    status: 'ready' | 'preparing',
    tenant = 'tenant-a',
    location = 'loc-a',
    revision = 4
  ) {
    db.prepare(
      `INSERT INTO local_kds_items
         (tenant_id, item_id, location_id, local_order_id, station_id, status, local_revision,
          pending_sync, sent_at, ready_at, updated_at)
       VALUES (?, ?, ?, 'lo-1', 'grill', ?, ?, 0, ?, ?, ?)`
    ).run(
      tenant,
      ITEM,
      location,
      status,
      revision,
      NOW_ISO,
      status === 'ready' ? NOW_ISO : null,
      NOW_ISO
    );
  }
  const localRow = (tenant = 'tenant-a') =>
    db
      .prepare(
        `SELECT status, local_revision AS rev, ready_at AS readyAt FROM local_kds_items
         WHERE tenant_id = ? AND item_id = ?`
      )
      .get(tenant, ITEM) as { status: string; rev: number; readyAt: string | null } | undefined;
  function seedBump(syncResult: string | null) {
    db.prepare(
      `INSERT INTO kds_bump_log
         (id, tenant_id, location_id, device_id, order_id, item_id, from_status, to_status,
          base_revision, new_revision, dedupe_key, occurred_at, sync_result)
       VALUES ('b-1', 'tenant-a', 'loc-a', 'kds-1', ?, ?, 'preparing', 'ready', 3, 4, 'k-1', ?, ?)`
    ).run(ORDER, ITEM, NOW_ISO, syncResult);
  }
  const cachedRows = () =>
    (db.prepare('SELECT COUNT(*) AS c FROM kds_cloud_mirror_stations').get() as { c: number }).c;

  beforeEach(async () => {
    mode = 'ok';
    stationGets = 0;
    recallPatches = 0;
    server = http.createServer((req, res) => {
      req.resume();
      req.on('end', () => {
        if (mode === 'down') return void req.socket.destroy();
        res.setHeader('content-type', 'application/json');
        if (req.method === 'PATCH' && req.url?.endsWith('/recall')) {
          recallPatches += 1;
          if (mode === 'refuse404') {
            res.statusCode = 404;
            return void res.end('{"statusCode":404,"message":"nema"}');
          }
          return void res.end(JSON.stringify({ itemId: ITEM, status: 'preparing', revision: 5 }));
        }
        if (req.url?.startsWith('/api/v1/kds/stations')) {
          stationGets += 1;
          if (mode === 'bad502') {
            res.statusCode = 502;
            return void res.end('upstream');
          }
          if (mode === 'refuse401') {
            res.statusCode = 401;
            return void res.end('{"statusCode":401}');
          }
          if (mode === 'notlist') return void res.end('{"stations":"not an array"}');
          const withInactive = req.url.includes('includeInactive=true');
          const list = withInactive ? [STATION, INACTIVE] : [STATION];
          // An extra field the gateway must not keep.
          return void res.end(JSON.stringify(list.map((s) => ({ ...s, internalNote: 'drop me' }))));
        }
        res.end('{}');
      });
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    cloudUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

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

  describe('GET /kds/stations', () => {
    it('cloud up: the answer passes through unchanged and is cached', async () => {
      const res = await stations();
      expect(res.statusCode).toBe(200);
      expect(res.headers['x-kds-source']).toBe('cloud');
      expect(res.json()).toHaveLength(1);
      expect(res.json()[0].internalNote).toBe('drop me'); // the cloud's own body, untouched
      expect(cachedRows()).toBe(1);
    });

    it('cloud down: the cached list, from the gateway, without the fields it does not keep', async () => {
      await stations();
      cloudKnownDown();
      const getsBefore = stationGets;

      const res = await stations();
      expect(res.statusCode).toBe(200);
      expect(res.headers['x-kds-source']).toBe('local');
      expect(res.headers['x-kds-last-synced-at']).toBe(NOW_ISO);
      expect(res.json()).toEqual([STATION]); // internalNote is gone
      expect(stationGets).toBe(getsBefore); // nobody waited for a dead cloud
    });

    it('cloud down and nothing cached: 503 KDS_LOCAL_UNAVAILABLE, not an invented list', async () => {
      cloudKnownDown();
      const res = await stations();
      expect(res.statusCode).toBe(503);
      expect(res.json()).toMatchObject({ code: 'KDS_LOCAL_UNAVAILABLE' });
    });

    it('the cache is per includeInactive: the active-only list is never served for the other query', async () => {
      await stations(); // active only
      cloudKnownDown();
      const withInactive = await stations('?includeInactive=true');
      expect(withInactive.statusCode).toBe(503);
      expect((await stations()).json()).toEqual([STATION]);
    });

    it('another tenant and another location never see this one cache', async () => {
      await stations();
      cloudKnownDown();
      const otherTenant = pair('kds-b', 'kds', 'tenant-b', 'loc-a');
      const otherLocation = pair('kds-c', 'kds', 'tenant-a', 'loc-b');
      expect((await stations('', otherTenant)).statusCode).toBe(503);
      expect((await stations('', otherLocation)).statusCode).toBe(503);
    });

    it('survives a restart: a new service on the same database file still has it', async () => {
      await stations();
      const fresh = new LocalKdsService(db, logger, { now: () => new Date(NOW_ISO) });
      expect(
        fresh.cloudStations({ tenantId: 'tenant-a', locationId: 'loc-a' }, false)
      ).toMatchObject({ lastSyncedAt: NOW_ISO });
    });

    it('a cache older than twelve hours is not served', async () => {
      await stations();
      db.prepare(`UPDATE kds_cloud_mirror_stations SET last_synced_at = ?`).run(
        '2026-12-22T21:00:00.000Z'
      );
      cloudKnownDown();
      expect((await stations()).statusCode).toBe(503);
    });

    it('a 502, or a 200 that is not a station list, never replaces the cache', async () => {
      await stations();
      db.prepare(
        `UPDATE kds_cloud_mirror_stations SET last_synced_at = '2026-12-23T08:00:00.000Z'`
      ).run();
      for (const bad of ['bad502', 'notlist'] as const) {
        mode = bad;
        await stations();
        const row = db
          .prepare(`SELECT last_synced_at AS at FROM kds_cloud_mirror_stations`)
          .get() as { at: string };
        expect(row.at, bad).toBe('2026-12-23T08:00:00.000Z');
      }
    });

    it('a 502 from a reachable cloud serves the cache', async () => {
      await stations();
      mode = 'bad502';
      const res = await stations();
      expect(res.statusCode).toBe(200);
      expect(res.headers['x-kds-source']).toBe('local');
    });

    it('a 401 from the cloud passes through and deletes the cache with it', async () => {
      await stations();
      mode = 'refuse401';
      const res = await stations();
      expect(res.statusCode).toBe(401);
      expect(cachedRows()).toBe(0);
    });

    it.each([
      [
        'suspended',
        { isLocked: true, reasonCode: 'ENTITLEMENT_SUSPENDED', plainExpiry: false },
        423,
      ],
      ['revoked', { isLocked: true, reasonCode: 'INSTALLATION_REVOKED', plainExpiry: false }, 423],
      ['no licence', { isLocked: true, reasonCode: 'ENTITLEMENT_MISSING' }, 402],
    ])(
      'licence %s: refused even with a cache, and the cloud is not asked',
      async (_n, state, status) => {
        await stations();
        const getsBefore = stationGets;
        licence = state;
        const res = await stations();
        expect(res.statusCode).toBe(status);
        expect(stationGets).toBe(getsBefore);
      }
    );

    it('a real expiry with nothing cached asks the cloud, as it did before the cache', async () => {
      licence = { isLocked: true, reasonCode: 'ENTITLEMENT_EXPIRED', plainExpiry: true };
      const res = await stations();
      expect(res.statusCode).toBe(200);
      expect(res.headers['x-kds-source']).toBe('cloud');
      expect(stationGets).toBe(1);
    });

    it('a real expiry still reads: from the cache, without asking the cloud', async () => {
      await stations();
      const getsBefore = stationGets;
      licence = { isLocked: true, reasonCode: 'ENTITLEMENT_EXPIRED', plainExpiry: true };
      const res = await stations();
      expect(res.statusCode).toBe(200);
      expect(res.headers['x-kds-source']).toBe('local');
      expect(stationGets).toBe(getsBefore);
    });
  });

  describe('PATCH /kds/items/:itemId/recall', () => {
    it('cloud up and nothing waiting: forwarded, and the gateway row follows the cloud', async () => {
      seedLocalItem('ready');
      const res = await recall();
      expect(res.statusCode).toBe(200);
      expect(res.json()).toMatchObject({ itemId: ITEM, status: 'preparing' });
      expect(recallPatches).toBe(1);
      expect(localRow()).toEqual({ status: 'preparing', rev: 5, readyAt: null });
    });

    it('cloud known down: 409 KDS_RECALL_NEEDS_CLOUD, nothing sent and nothing changed', async () => {
      seedLocalItem('ready');
      cloudKnownDown();
      const res = await recall();
      expect(res.statusCode).toBe(409);
      expect(res.json()).toMatchObject({
        code: 'KDS_RECALL_NEEDS_CLOUD',
        message: 'Vraćanje stavke radi kad se veza vrati.',
      });
      expect(recallPatches).toBe(0);
      expect(localRow()).toMatchObject({ status: 'ready', rev: 4 });
    });

    it.each([
      ['not yet sent', null],
      ['held', 'held:licence'],
    ])(
      'the cloud is up but the ready of this item is %s: 409, the recall would overtake it',
      async (_n, result) => {
        seedLocalItem('ready');
        seedBump(result);
        const res = await recall();
        expect(res.statusCode).toBe(409);
        expect(res.json().code).toBe('KDS_RECALL_NEEDS_CLOUD');
        expect(recallPatches).toBe(0);
        expect(localRow()).toMatchObject({ status: 'ready' });
      }
    );

    it.each([
      ['refused', 'rejected:order_cancelled'],
      ['dead-lettered', 'dead_lettered:max_attempts'],
    ])(
      'the ready of this item is %s: 409 KDS_RECALL_NOT_APPLICABLE, the cloud never had it, waiting for the link would never help',
      async (_n, result) => {
        seedLocalItem('ready');
        seedBump(result);
        const res = await recall();
        expect(res.statusCode).toBe(409);
        expect(res.json()).toMatchObject({
          code: 'KDS_RECALL_NOT_APPLICABLE',
          message: 'Stavka nije potvrđena u oblaku.',
        });
        expect(recallPatches).toBe(0);
        expect(localRow()).toMatchObject({ status: 'ready' });
      }
    );

    it('a ready the cloud has answered does not hold the recall back', async () => {
      seedLocalItem('ready');
      seedBump('delivered:applied');
      expect((await recall()).statusCode).toBe(200);
      expect(recallPatches).toBe(1);
    });

    it('another tenant row with the same item id is never touched by this tenant recall', async () => {
      seedLocalItem('ready');
      seedLocalItem('ready', 'tenant-b');
      expect((await recall()).statusCode).toBe(200);
      expect(localRow('tenant-a')).toMatchObject({ status: 'preparing' });
      expect(localRow('tenant-b')).toMatchObject({ status: 'ready', rev: 4 });
    });

    it('a row already past ready-to-preparing is left alone (guarded on ready)', async () => {
      seedLocalItem('preparing');
      expect((await recall()).statusCode).toBe(200);
      expect(localRow()).toMatchObject({ status: 'preparing', rev: 4 });
    });

    it('the cloud refuses (404): the answer passes through and the row stays', async () => {
      seedLocalItem('ready');
      mode = 'refuse404';
      const res = await recall();
      expect(res.statusCode).toBe(404);
      expect(localRow()).toMatchObject({ status: 'ready', rev: 4 });
    });

    it('sent but unanswered (cloud dies mid-request): 504 result unknown, row unchanged', async () => {
      seedLocalItem('ready');
      mode = 'down'; // the selector has not noticed yet, so the request is made and gets no answer
      const res = await recall();
      expect(res.statusCode).toBe(504);
      expect(res.json()).toMatchObject({ code: 'KDS_RECALL_RESULT_UNKNOWN', refreshBoard: true });
      expect(localRow()).toMatchObject({ status: 'ready', rev: 4 });
    });

    it('only a kitchen screen may recall', async () => {
      seedLocalItem('ready');
      const till = pair('pos-1', 'pos');
      const res = await recall(till);
      expect(res.statusCode).toBe(403);
      expect(recallPatches).toBe(0);
    });

    it.each([
      [
        'suspended',
        { isLocked: true, reasonCode: 'ENTITLEMENT_SUSPENDED', plainExpiry: false },
        423,
      ],
      ['no licence', { isLocked: true, reasonCode: 'ENTITLEMENT_MISSING' }, 402],
      // The cloud keeps recall locked after a real expiry (only bump is on its lapsed-licence list).
      [
        'a real expiry',
        { isLocked: true, reasonCode: 'ENTITLEMENT_EXPIRED', plainExpiry: true },
        402,
      ],
    ])('licence %s: refused and nothing is sent', async (_n, state, status) => {
      seedLocalItem('ready');
      licence = state;
      const res = await recall();
      expect(res.statusCode).toBe(status);
      expect(recallPatches).toBe(0);
      expect(localRow()).toMatchObject({ status: 'ready' });
    });
  });
});
