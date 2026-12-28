import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Fastify, { type FastifyInstance } from 'fastify';
import Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { Config } from '../config/index.js';
import { runMigrations } from '../database/migrate.js';
import {
  DeviceAuthService,
  generateDeviceCredential,
  registerDeviceAuth,
  sha256Hex,
} from '../core/device-auth.js';
import { HardLockManager, hardLockAllowlist, installHardLock } from './hard-lock.js';
import { LicenceStore } from '../licensing/licence-store.js';
import { LicenceClient } from '../licensing/licence-client.js';
import { LicenceManager } from '../licensing/licence-manager.js';
import { TrustedClock } from '../licensing/trusted-clock.js';
import { ParentDouble } from '../test-support/parent-double.js';

/**
 * The HTTP 423 a paired till really gets when Centralni admin suspends the subscription, and the
 * way back. Nothing here is a hand-made lock state: the licence is signed by the parent double,
 * stored and verified by the real LicenceManager, judged by the real HardLockManager, and the
 * request comes through the real device auth and the real installHardLock hooks of a paired
 * device. Route handlers are stubs that record they ran: the question is what the door does.
 */

const LAN_HOST = '192.168.1.50:3100';
const logger = { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} } as any;
const config = {} as Config;

let dataDir: string;
let db: Database.Database;
let double: ParentDouble;
let app: FastifyInstance;
let reached: string[];
let lock: HardLockManager;
let licence: LicenceManager;
let till: Record<string, string>;
const nowMs = Date.parse('2026-12-27T10:00:00.000Z');
const now = () => new Date(nowMs);

beforeEach(async () => {
  dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'suspension-423-'));
  db = new Database(path.join(dataDir, 'site-gateway.db'));
  runMigrations(db);
  double = new ParentDouble(now());
  double.now = now;
  reached = [];

  const store = new LicenceStore(db, dataDir);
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
  lock = new HardLockManager(
    config,
    {
      licence,
      clock,
      // What the print gate asks the till database: o-1 is a bill paid in full on printer pr-1.
      isLocationPrinter: (_scope: unknown, printerId: string) => printerId === 'pr-1',
      isPaidOrder: (_scope: unknown, orderId: string) => orderId === 'o-1',
    } as any,
    logger
  );

  // A paired till: the credential is the real one, hashed into the device table as pairing does.
  const credential = generateDeviceCredential();
  db.prepare(
    `INSERT INTO device (id, site_id, name, credential_hash, tenant_id, location_id, status, cloud_device_id, device_type)
     VALUES ('pos-1', 'site', 'pos-1', ?, 'tenant-a', 'loc-a', 'active', 'cloud-pos-1', 'pos')`
  ).run(sha256Hex(credential));
  till = { host: LAN_HOST, 'x-device-id': 'pos-1', 'x-device-credential': credential };

  app = Fastify();
  registerDeviceAuth(app, new DeviceAuthService(db, logger), logger, {});
  installHardLock(app, lock);
  const record = (name: string) => async () => {
    reached.push(name);
    return { ok: true };
  };
  app.post('/api/backend/orders', record('new-order'));
  app.post('/orders/:id/payments', record('close-bill'));
  app.post('/print/jobs', record('print'));
  app.get('/orders/open', record('open-bills'));
  app.get('/api/backend/catalog/products', record('menu'));
  await app.ready();
});

afterEach(async () => {
  await app.close();
  db.close();
  fs.rmSync(dataDir, { recursive: true, force: true });
});

const newOrder = () =>
  app.inject({ method: 'POST', url: '/api/backend/orders', headers: till, payload: {} });
const closeBill = () =>
  app.inject({ method: 'POST', url: '/orders/o-1/payments', headers: till, payload: {} });
const print = (documentId = 'o-1') =>
  app.inject({
    method: 'POST',
    url: '/print/jobs',
    headers: till,
    payload: { documentType: 'receipt', documentId, printerId: 'pr-1', payload: 'RAW' },
  });
const get = (url: string) => app.inject({ method: 'GET', url, headers: till });

describe('a paired till under a suspended subscription', () => {
  it('works while the subscription is active', async () => {
    await lock.forceRefresh();
    expect((await newOrder()).statusCode).toBe(200);
    expect((await get('/api/backend/catalog/products')).statusCode).toBe(200);
    expect(reached).toEqual(['new-order', 'menu']);
  });

  it('gets 423 with the suspension reason on a new order and on the menu, and nothing runs', async () => {
    double.reissue({ subscriptionStatus: 'suspended' });
    await licence.refreshLicence();
    await lock.forceRefresh();

    const order = await newOrder();
    expect(order.statusCode).toBe(423);
    expect(order.json()).toMatchObject({
      error: 'Locked',
      reasonCode: 'ENTITLEMENT_SUSPENDED',
      reason: 'Pretplata je suspendovana.',
    });
    // A suspension is a BLOCKED lock: the menu is shut as well, not only the writes.
    const menu = await get('/api/backend/catalog/products');
    expect(menu.statusCode).toBe(423);
    expect(menu.json()).toMatchObject({ reasonCode: 'ENTITLEMENT_SUSPENDED' });
    expect(reached).toEqual([]);
  });

  it('still lets the cashier see, pay, close and print a bill that is already open', async () => {
    double.reissue({ subscriptionStatus: 'suspended' });
    await licence.refreshLicence();
    await lock.forceRefresh();

    expect((await get('/orders/open?tableId=t1')).statusCode).toBe(200);
    expect((await closeBill()).statusCode).toBe(200);
    expect((await print()).statusCode).toBe(200);
    expect(reached).toEqual(['open-bills', 'close-bill', 'print']);
  });

  it('prints only a paid receipt: another document is refused with 423', async () => {
    double.reissue({ subscriptionStatus: 'suspended' });
    await licence.refreshLicence();
    await lock.forceRefresh();

    expect((await print('o-unpaid')).statusCode).toBe(423);
    expect(reached).toEqual([]);
  });

  it('opens again on the first refresh after the subscription is restored, without a restart', async () => {
    double.reissue({ subscriptionStatus: 'suspended' });
    await licence.refreshLicence();
    await lock.forceRefresh();
    expect((await newOrder()).statusCode).toBe(423);

    double.reissue({ subscriptionStatus: 'active' });
    await licence.refreshLicence();
    await lock.forceRefresh();

    expect((await newOrder()).statusCode).toBe(200);
    expect((await get('/api/backend/catalog/products')).statusCode).toBe(200);
    expect(reached).toEqual(['new-order', 'menu']);
  });

  it('is refused for a device that is not paired, suspension or not (the 423 is not the first door)', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/api/backend/orders',
      headers: { host: LAN_HOST, 'x-device-id': 'pos-1', 'x-device-credential': 'wrong' },
      payload: {},
    });
    expect([401, 403]).toContain(res.statusCode);
    expect(reached).toEqual([]);
  });
});
