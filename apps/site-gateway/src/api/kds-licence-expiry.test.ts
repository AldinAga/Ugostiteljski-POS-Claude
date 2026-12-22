import Fastify, { type FastifyInstance } from 'fastify';
import Database from 'better-sqlite3';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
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
import { HardLockManager, hardLockAllowlist, installHardLock } from '../components/hard-lock.js';
import type { Config } from '../config/index.js';
import { LicenceStore } from '../licensing/licence-store.js';
import { LicenceClient } from '../licensing/licence-client.js';
import { LicenceManager } from '../licensing/licence-manager.js';
import { TrustedClock } from '../licensing/trusted-clock.js';
import { ParentDouble } from '../test-support/parent-double.js';
import { registerCloudProxy } from './cloud-proxy.js';

/**
 * The kitchen under a REAL licence: a LicenceManager holding licences signed by the SDK (the
 * ParentDouble), a TrustedClock, the real HardLockManager installed with installHardLock, and the
 * real local KDS routes over SQLite. Nothing about the lock is stubbed (kds-hard-lock.test.ts
 * drives the same routes with a licence source it controls; this file proves the real licence
 * states reach the same answers). The clock is moved by hand.
 */

const DAY = 24 * 60 * 60 * 1000;
const LAN_HOST = '192.168.1.50:3100';
const ORIGIN = `http://${LAN_HOST}`;
const logger = { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} } as any;
const config = {} as Config; // production defaults: ENTITLEMENT_HARD_LOCK_ACTIONS unset

describe('local KDS under a real licence expiry', () => {
  let dataDir: string;
  let db: Database.Database;
  let double: ParentDouble;
  let nowMs: number;
  let app: FastifyInstance;
  let licence: LicenceManager;
  let store: LicenceStore;
  let lock: HardLockManager;
  let screen: Record<string, string>;
  const now = () => new Date(nowMs);

  beforeEach(async () => {
    dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kds-licence-expiry-'));
    db = new Database(path.join(dataDir, 'site-gateway.db'));
    runMigrations(db);
    nowMs = Date.parse('2026-12-22T10:00:00.000Z');
    double = new ParentDouble(now());
    double.now = now;

    store = new LicenceStore(db, dataDir);
    licence = new LicenceManager({
      store,
      client: new LicenceClient({ baseUrl: double.baseUrl, fetchImpl: double.fetch, now }),
      rootKeySet: double.rootKeySet(),
      logger,
      version: '1.4.0',
      safeModeAllowed: hardLockAllowlist(config),
      now,
    });
    expect(await licence.activate(double.issueActivationCode())).toMatchObject({ ok: true });
    const clock = new TrustedClock(db, { memory: () => store.getMemory(), now });
    lock = new HardLockManager(config, { licence, clock }, logger);

    const credential = generateDeviceCredential();
    db.prepare(
      `INSERT INTO device (id, site_id, name, credential_hash, tenant_id, location_id, status, cloud_device_id, device_type)
       VALUES ('kds-1', 'site', 'kds-1', ?, 'tenant-a', 'loc-a', 'active', 'cloud-kds-1', 'kds')`
    ).run(sha256Hex(credential));
    screen = { 'x-device-id': 'kds-1', 'x-device-credential': credential };

    const orders = new LocalOrderService(db, logger, { now });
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

    app = Fastify();
    registerDeviceAuth(app, new DeviceAuthService(db, logger), logger, {});
    installHardLock(app, lock);
    await registerCloudProxy(app, {
      // Nothing listens here: a request that wrongly reached the cloud would fail loudly.
      cloudApiUrl: 'http://127.0.0.1:9',
      deviceId: 'gateway-1',
      deviceCredential: 'gateway-secret',
      localKds: {
        service: new LocalKdsService(db, logger, { now }),
        getLicenceState: () => lock.getHardLockState(),
        selector: new KdsSourceSelector(),
      },
    });
    await app.ready();
  });

  afterEach(async () => {
    await app.close();
    db.close();
    fs.rmSync(dataDir, { recursive: true, force: true });
  });

  const call = (method: 'GET' | 'PATCH', url: string, payload?: unknown) =>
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

  const expectLocked = async (reasonCode: string) => {
    for (const res of [await board(), await bump()]) {
      expect(res.statusCode).toBe(423);
      expect(res.json()).toMatchObject({ code: 'KDS_LICENCE_LOCKED', reasonCode });
    }
    expect(outbox()).toHaveLength(0);
  };

  it('control: a valid licence is unlocked and the bump goes through', async () => {
    expect(await lock.forceRefresh()).toMatchObject({ isLocked: false });
    // Unlocked, so the board is the cloud's to answer; nothing listens there, and one failed
    // request is a 503 with a retry hint (not a lock, and not yet the local board).
    const first = await board();
    expect(first.statusCode).toBe(503);
    expect(first.json()).toMatchObject({ code: 'KDS_CLOUD_UNREACHABLE' });
    expect((await board()).json()).toMatchObject({ source: 'local' });
    expect((await bump()).statusCode).toBe(202);
  });

  describe('past grace_until (a real expiry)', () => {
    beforeEach(async () => {
      const grace = Date.parse(store.getEnvelope()!.payload.grace_until);
      nowMs = grace + 1;
      expect(licence.evaluate().state).toBe('EXPIRED');
      expect(await lock.forceRefresh()).toMatchObject({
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

    it('lets an existing item move forward and writes exactly one outbox row', async () => {
      const res = await bump();
      expect(res.statusCode).toBe(202);
      expect(res.json()).toMatchObject({ itemId: 'item-1', status: 'preparing' });
      expect(outbox()).toHaveLength(1);
    });

    it('answers 402 subscription_expired for an item that does not exist, nothing written', async () => {
      const res = await bump('item-unknown');
      expect(res.statusCode).toBe(402);
      expect(res.json()).toMatchObject({ code: 'subscription_expired' });
      expect(outbox()).toHaveLength(0);
    });
  });

  it('a cancelled subscription (same reasonCode, valid_until still ahead) is 423 on board and bump', async () => {
    double.reissue({ subscriptionStatus: 'cancelled' });
    await licence.refreshLicence();
    expect(await lock.forceRefresh()).toMatchObject({
      isLocked: true,
      reasonCode: 'ENTITLEMENT_EXPIRED',
      plainExpiry: false,
    });
    await expectLocked('ENTITLEMENT_EXPIRED');
  });

  it('a suspended subscription is 423 on board and bump', async () => {
    double.reissue({ subscriptionStatus: 'suspended' });
    await licence.refreshLicence();
    expect(await lock.forceRefresh()).toMatchObject({ reasonCode: 'ENTITLEMENT_SUSPENDED' });
    await expectLocked('ENTITLEMENT_SUSPENDED');
  });

  it('a revoked installation is 423 on board and bump', async () => {
    double.revoke(store.getInstallationId()!);
    // An unsigned verdict counts only after three of them, more than an hour apart in total.
    for (let i = 0; i < 3; i++) {
      if (i > 0) nowMs += 31 * 60 * 1000;
      await licence.heartbeat();
    }
    expect(await lock.forceRefresh()).toMatchObject({ reasonCode: 'INSTALLATION_REVOKED' });
    await expectLocked('INSTALLATION_REVOKED');
  });

  it('the day before grace_until is not an expiry yet: the lock is off and the board is not marked expired', async () => {
    nowMs = Date.parse(store.getEnvelope()!.payload.grace_until) - DAY;
    expect(await lock.forceRefresh()).toMatchObject({ isLocked: false });
    expect((await board()).json()).not.toMatchObject({ licenceLock: 'expired' });
  });
});
