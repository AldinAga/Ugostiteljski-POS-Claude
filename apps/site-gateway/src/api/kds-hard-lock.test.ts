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
import { KdsSourceSelector } from '../components/kds/kds-source-selector.js';
import { HardLockManager, installHardLock } from '../components/hard-lock.js';
import type { LicenceSnapshot } from '../licensing/licence-manager.js';
import type { Config } from '../config/index.js';
import { registerCloudProxy } from './cloud-proxy.js';

/**
 * The kitchen under a REAL hard lock: the lock is installed with installHardLock (the function
 * main.ts calls), driven by a licence source, in front of the real cloud proxy and the local KDS
 * routes over real SQLite. What the lock allows is decided by the route table, what the kitchen may
 * do under each lock reason by the KDS gate; these tests pin both together.
 */

const LAN_HOST = '192.168.1.50:3100';
const ORIGIN = `http://${LAN_HOST}`;
const logger = { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} } as any;

function snapshot(over: Partial<LicenceSnapshot> = {}): LicenceSnapshot {
  return {
    activated: true,
    revoked: false,
    state: 'EXPIRED',
    subscriptionStatus: 'active',
    centralAdminReachable: true,
    ...over,
  } as LicenceSnapshot;
}

describe('local KDS under the installed hard lock', () => {
  let cloudSeen: string[];
  let cloudServer: http.Server;
  let db: Database.Database;
  let app: FastifyInstance;
  let lock: HardLockManager;
  let current: LicenceSnapshot;
  let tamper: boolean;
  let screen: Record<string, string>;

  beforeEach(async () => {
    cloudSeen = [];
    cloudServer = http.createServer((req, res) => {
      cloudSeen.push(`${req.method} ${req.url}`);
      res.setHeader('content-type', 'application/json');
      res.end('{"orders":[]}');
    });
    await new Promise<void>((resolve) => cloudServer.listen(0, '127.0.0.1', resolve));
    const cloudUrl = `http://127.0.0.1:${(cloudServer.address() as AddressInfo).port}`;

    db = new Database(':memory:');
    runMigrations(db);
    current = snapshot();
    tamper = false;
    const credential = generateDeviceCredential();
    db.prepare(
      `INSERT INTO device (id, site_id, name, credential_hash, tenant_id, location_id, status, cloud_device_id, device_type)
       VALUES ('kds-1', 'site', 'kds-1', ?, 'tenant-a', 'loc-a', 'active', 'cloud-kds-1', 'kds')`
    ).run(sha256Hex(credential));
    screen = { 'x-device-id': 'kds-1', 'x-device-credential': credential };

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

    lock = new HardLockManager(
      {} as Config,
      {
        licence: { evaluate: () => current },
        clock: { isRollbackSuspected: () => tamper, getLastTrustedTime: () => null },
      },
      logger
    );
    app = Fastify();
    registerDeviceAuth(app, new DeviceAuthService(db, logger), logger, {});
    installHardLock(app, lock);
    await registerCloudProxy(app, {
      cloudApiUrl: cloudUrl,
      deviceId: 'gateway-1',
      deviceCredential: 'gateway-secret',
      localKds: {
        service: new LocalKdsService(db, logger, {
          now: () => new Date('2026-12-22T10:00:00.000Z'),
        }),
        getLicenceState: () => lock.getHardLockState(),
        selector: new KdsSourceSelector(),
      },
    });
    await app.ready();
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await app.close();
    await new Promise<void>((resolve) => {
      cloudServer.closeAllConnections();
      cloudServer.close(() => resolve());
    });
    db.close();
  });

  /** Moves the licence and makes the lock re-evaluate now (its state is cached for 5 s). */
  async function setLicence(over: Partial<LicenceSnapshot>, clockTamper = false) {
    current = snapshot(over);
    tamper = clockTamper;
    await lock.forceRefresh();
  }

  const call = (
    method: 'GET' | 'PATCH' | 'POST' | 'HEAD' | 'OPTIONS',
    url: string,
    payload?: unknown
  ) =>
    app.inject({
      method,
      url,
      headers: { host: LAN_HOST, origin: ORIGIN, ...screen },
      ...(payload === undefined ? {} : { payload: payload as object }),
    });
  const board = () => call('GET', '/api/backend/kds/board');
  const bump = (itemId = 'item-1') =>
    call('PATCH', `/api/backend/kds/items/${itemId}/bump`, {
      orderId: 'order-1',
      toStatus: 'preparing',
    });
  const outbox = () =>
    db.prepare(`SELECT id FROM outbox WHERE event_type = 'kds.item.bumped.offline'`).all();

  describe('a real expiry', () => {
    beforeEach(() => setLicence({ state: 'EXPIRED', subscriptionStatus: 'active' }));

    it('the lock really is on', async () => {
      expect(await lock.getHardLockState()).toMatchObject({
        isLocked: true,
        reasonCode: 'ENTITLEMENT_EXPIRED',
        plainExpiry: true,
      });
    });

    it('serves the board', async () => {
      const res = await board();
      expect(res.statusCode).toBe(200);
      expect(res.json()).toMatchObject({ source: 'local', licenceLock: 'expired' });
    });

    it('lets an existing queued item move forward, and writes the outbox row', async () => {
      const res = await bump();
      expect(res.statusCode).toBe(202);
      expect(res.json()).toMatchObject({
        itemId: 'item-1',
        status: 'preparing',
        pendingSync: true,
      });
      expect(outbox()).toHaveLength(1);
    });

    it('answers 402 subscription_expired for an item that does not exist, nothing written', async () => {
      const res = await bump('item-unknown');
      expect(res.statusCode).toBe(402);
      expect(res.json()).toMatchObject({ code: 'subscription_expired' });
      expect(outbox()).toHaveLength(0);
    });

    it('keeps every other PATCH under /api/backend locked, and never reaches the cloud', async () => {
      for (const url of [
        '/api/backend/orders/order-1',
        '/api/backend/kds/items/item-1',
        '/api/backend/kds/items/item-1/bump/extra',
        '/api/backend/kds/items/a/b/bump',
        '/api/backend/kds/items/../orders/bump',
        '/api/backend/kds/items/%2e%2e/bump',
        '/api/backend/kds/items/item-1/bumpx',
        '/api/backend/kds/station/item-1/bump',
      ]) {
        const res = await call('PATCH', url, { orderId: 'order-1', toStatus: 'preparing' });
        expect(res.statusCode, url).toBe(423);
      }
      expect(cloudSeen).toEqual([]);
      expect(outbox()).toHaveLength(0);
    });

    it('matches the pathname only: a query string does not turn another route into the bump route', async () => {
      const res = await call('PATCH', '/api/backend/orders/order-1?x=/kds/items/i/bump');
      expect(res.statusCode).toBe(423);
      expect(cloudSeen).toEqual([]);
    });

    it('the bump route is PATCH only: POST and DELETE on it stay locked', async () => {
      for (const method of ['POST', 'DELETE'] as const) {
        const res = await app.inject({
          method,
          url: '/api/backend/kds/items/item-1/bump',
          headers: { host: LAN_HOST, origin: ORIGIN, ...screen },
        });
        expect(res.statusCode, method).toBe(423);
      }
    });

    it('a new order write stays blocked', async () => {
      const res = await call('POST', '/api/backend/orders', { type: 'dine_in' });
      expect(res.statusCode).toBe(423);
      expect(res.json()).toMatchObject({ error: 'Locked', reasonCode: 'ENTITLEMENT_EXPIRED' });
      expect(cloudSeen).toEqual([]);
    });

    it('HEAD and OPTIONS are not judged by the lock (unchanged)', async () => {
      for (const method of ['HEAD', 'OPTIONS'] as const) {
        const res = await call(method, '/api/backend/kds/board');
        expect(res.statusCode, method).not.toBe(423);
      }
    });
  });

  describe('every other lock reads and writes 423', () => {
    const cases: Array<[string, Partial<LicenceSnapshot>, boolean, string]> = [
      [
        'suspended',
        { state: 'EXPIRED', subscriptionStatus: 'suspended' },
        false,
        'ENTITLEMENT_SUSPENDED',
      ],
      ['revoked', { revoked: true }, false, 'INSTALLATION_REVOKED'],
      ['clock tamper', { state: 'VALID' }, true, 'CLOCK_TAMPER_SUSPECTED'],
      // The same reasonCode as a real expiry; only plainExpiry tells them apart.
      [
        'cancelled',
        { state: 'EXPIRED', subscriptionStatus: 'cancelled' },
        false,
        'ENTITLEMENT_EXPIRED',
      ],
    ];

    it.each(cases)(
      '%s: board GET and bump are 423, nothing written',
      async (_n, over, clock, code) => {
        await setLicence(over, clock);
        for (const res of [await board(), await bump()]) {
          expect(res.statusCode).toBe(423);
          expect(res.json()).toMatchObject({ code: 'KDS_LICENCE_LOCKED', reasonCode: code });
        }
        expect(outbox()).toHaveLength(0);
        expect(cloudSeen).toEqual([]);
      }
    );

    it('a reason this code does not know (a future licence_blocked) locks, it is not an expiry', async () => {
      vi.spyOn(lock, 'getHardLockState').mockResolvedValue({
        isLocked: true,
        reason: 'x',
        reasonCode: 'licence_blocked',
        allowlistedActions: [],
      });
      for (const res of [await board(), await bump()]) {
        expect(res.statusCode).toBe(423);
        expect(res.json()).toMatchObject({ reasonCode: 'licence_blocked' });
      }
      expect(outbox()).toHaveLength(0);
    });
  });

  it('unlocked: the bump goes through the same route', async () => {
    await setLicence({ state: 'VALID' });
    expect((await bump()).statusCode).toBe(202);
  });
});
