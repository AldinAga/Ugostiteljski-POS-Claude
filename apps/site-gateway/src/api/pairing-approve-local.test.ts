import Fastify, { type FastifyInstance } from 'fastify';
import Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { runMigrations } from '../database/migrate.js';
import {
  DeviceAuthService,
  generateDeviceCredential,
  registerDeviceAuth,
  sha256Hex,
} from '../core/device-auth.js';
import { EmployeeAssertionVerifier } from '../core/employee-assertion.js';
import { PairingRequestStore } from '../components/pairing-requests.js';
import { DevicePairingService } from '../components/device-pairing.js';
import { HardLockManager, installHardLock } from '../components/hard-lock.js';
import type { Config } from '../config/index.js';
import type { LicenceSnapshot } from '../licensing/licence-manager.js';
import { registerApiRoutes } from './routes.js';
import { GATEWAY_AJV_OPTIONS } from '../core/gateway.js';
import { makeAssertion, makeKeyPair } from '../test-support/employee-assertion.js';

/**
 * A till approving a waiting device while the internet is down. Behind the real device-auth hook
 * and the real assertion verifier, so each refusal below is the route's own guard answering.
 *
 * Every refusal test is built so that the OTHER guards would let the call through (a manager's
 * assertion, a till's credential, the cloud unreachable), and asserts the refusal's own code: two
 * guards answering 403 must not be able to stand in for each other.
 */

const TENANT = 'tenant-a';
const LAN_IP = '192.168.1.20';
const logger = { info() {}, warn() {}, error() {}, debug() {} } as any;
const config = {
  SITE_ID: 'site-test',
  TENANT_ID: TENANT,
  LOCATION_ID: 'loc-a',
} as unknown as Config;
const keys = makeKeyPair();

const MANAGER = makeAssertion(keys, {
  tenant_id: TENANT,
  employee_id: 'emp-manager',
  permissions: ['payments.void', 'settings.manage'],
});
const WAITER = makeAssertion(keys, {
  tenant_id: TENANT,
  employee_id: 'emp-waiter',
  permissions: ['payments.void', 'orders.add_item'],
});

describe('approving a waiting device on a till', () => {
  let db: Database.Database;
  let app: FastifyInstance;
  let store: PairingRequestStore;
  let pairing: DevicePairingService;
  let reachable: boolean;
  let clock: number;
  let licenceClock: number;
  let expireDuringParsing: boolean;

  function pairDevice(id: string, deviceType: 'pos' | 'kds'): Record<string, string> {
    const credential = generateDeviceCredential();
    db.prepare(
      `INSERT INTO device (id, site_id, name, credential_hash, tenant_id, location_id, status,
         device_type, origin)
       VALUES (?, 'site-test', ?, ?, ?, 'loc-a', 'active', ?, 'cloud')`
    ).run(id, id, sha256Hex(credential), TENANT, deviceType);
    return { 'x-device-id': id, 'x-device-credential': credential };
  }

  let till: Record<string, string>;
  let kitchen: Record<string, string>;

  beforeEach(async () => {
    reachable = false;
    clock = Date.parse('2026-10-28T10:00:00.000Z');
    licenceClock = clock;
    expireDuringParsing = false;
    const licenceExpiresAt = licenceClock + 1000;
    db = new Database(':memory:');
    runMigrations(db);
    store = new PairingRequestStore(db, () => clock);
    pairing = new DevicePairingService(config, db, logger);
    app = Fastify({ ajv: { customOptions: { ...GATEWAY_AJV_OPTIONS } } });
    registerDeviceAuth(app, new DeviceAuthService(db, logger), logger, {});
    const lock = new HardLockManager(
      config,
      {
        licence: {
          evaluate: () =>
            ({
              activated: true,
              revoked: false,
              state: licenceClock < licenceExpiresAt ? 'VALID' : 'EXPIRED',
              subscriptionStatus: 'active',
              validUntil: new Date(licenceExpiresAt).toISOString(),
            }) as LicenceSnapshot,
        },
        clock: {
          getTrustedNow: () => new Date(licenceClock),
          getLastTrustedTime: () => null,
          isRollbackSuspected: () => false,
        },
      },
      logger
    );
    installHardLock(app, lock);
    app.addHook('preParsing', async (_request, _reply, payload) => {
      if (expireDuringParsing) licenceClock = licenceExpiresAt;
      return payload;
    });
    registerApiRoutes(app, db, logger, {} as never, lock, pairing, {} as never, {
      pairingRequests: store,
      isCloudLinked: () => true,
      isCloudReachable: () => reachable,
      employeeVerifier: new EmployeeAssertionVerifier({
        publicKey: keys.publicKey,
        now: () => new Date(),
        logger,
        observeIssuedAt: () => {},
      }),
    });
    await app.ready();
    till = pairDevice('11111111-1111-4111-8111-111111111111', 'pos');
    kitchen = pairDevice('22222222-2222-4222-8222-222222222222', 'kds');
  });

  afterEach(async () => {
    pairing.stop();
    await app.close();
    db.close();
  });

  function waiting(deviceType: 'pos' | 'kds' = 'pos') {
    const created = store.create({ deviceType, clientIp: LAN_IP });
    if ('error' in created) throw new Error('could not create a request');
    return created;
  }

  const list = (headers: Record<string, string>, assertion?: string) =>
    app.inject({
      method: 'GET',
      url: '/api/pairing/requests',
      remoteAddress: LAN_IP,
      headers: assertion ? { ...headers, 'x-employee-assertion': assertion } : headers,
    });
  const approve = (
    id: string,
    headers: Record<string, string>,
    assertion: string | undefined,
    payload: unknown = { name: 'Kasa za šankom' }
  ) =>
    app.inject({
      method: 'POST',
      url: `/api/pairing/requests/${id}/approve-local`,
      remoteAddress: LAN_IP,
      headers: assertion ? { ...headers, 'x-employee-assertion': assertion } : headers,
      payload: payload as never,
    });

  const deviceCount = () =>
    (db.prepare('SELECT COUNT(*) AS c FROM device').get() as { c: number }).c;
  const statusOf = (id: string) => store.findForRelay(id)?.status;

  it('lists the waiting requests to a manager at a till, without their secrets', async () => {
    const first = waiting('pos');
    const second = waiting('kds');

    const res = await list(till, MANAGER);

    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual([
      {
        id: first.id,
        deviceType: 'pos',
        suggestedName: first.suggestedName,
        verificationCode: first.verificationCode,
        expiresAt: first.expiresAt,
      },
      {
        id: second.id,
        deviceType: 'kds',
        suggestedName: second.suggestedName,
        verificationCode: second.verificationCode,
        expiresAt: second.expiresAt,
      },
    ]);
    expect(res.body).not.toContain(first.secret);
  });

  it('refuses a kitchen screen on both routes with 403 PAIRING_NOT_ALLOWED', async () => {
    const request = waiting();

    const listed = await list(kitchen, MANAGER);
    const approved = await approve(request.id, kitchen, MANAGER);

    for (const res of [listed, approved]) {
      expect(res.statusCode).toBe(403);
      expect(res.json().error).toEqual({
        code: 'PAIRING_NOT_ALLOWED',
        message: 'Uređaje koji čekaju može da odobri samo kasa.',
      });
    }
    expect(deviceCount()).toBe(2);
    expect(statusOf(request.id)).toBe('pending');
  });

  it('refuses a till whose employee lacks settings.manage with 403 MANAGER_REQUIRED', async () => {
    const request = waiting();

    const listed = await list(till, WAITER);
    const approved = await approve(request.id, till, WAITER);

    for (const res of [listed, approved]) {
      expect(res.statusCode).toBe(403);
      expect(res.json().error).toEqual({
        code: 'MANAGER_REQUIRED',
        message: 'Odobriti može samo vlasnik ili menadžer.',
      });
    }
    expect(deviceCount()).toBe(2);
    expect(statusOf(request.id)).toBe('pending');
  });

  it('refuses a till with no employee logged in, with the assertion refusal', async () => {
    const res = await approve(waiting().id, till, undefined);
    expect(res.statusCode).toBe(403);
    expect(res.json().code).toBe('EMPLOYEE_REQUIRED');
    expect(deviceCount()).toBe(2);
  });

  it('sends the manager to Upravljanje lokalom with 409 USE_ADMIN while the cloud answers', async () => {
    reachable = true;
    const request = waiting();

    const res = await approve(request.id, till, MANAGER);

    expect(res.statusCode).toBe(409);
    expect(res.json().error).toEqual({
      code: 'USE_ADMIN',
      message: 'Internet radi. Odobrite uređaj u Upravljanju lokalom → Povezivanje restorana.',
    });
    expect(deviceCount()).toBe(2);
    expect(statusOf(request.id)).toBe('pending');
  });

  it('refuses approval when the licence expires after the initial lock check', async () => {
    const request = waiting();
    expireDuringParsing = true;
    // Cross the licence deadline inside the lifetime of the cached unlocked verdict.
    const wallClock = vi.spyOn(Date, 'now').mockImplementation(() => licenceClock);
    try {
      const res = await approve(request.id, till, MANAGER);

      expect(res.statusCode).toBe(423);
      expect(res.json()).toMatchObject({
        reasonCode: 'ENTITLEMENT_EXPIRED',
        message: 'Novi uređaj ne može da se odobri dok je licenca zaključana.',
      });
      expect(deviceCount()).toBe(2);
      expect(statusOf(request.id)).toBe('pending');
      expect((await list(till, MANAGER)).statusCode).toBe(200);
    } finally {
      wallClock.mockRestore();
    }
  });

  it('approves locally while the cloud is unreachable: one offline-minted device, collected once', async () => {
    const request = waiting('pos');

    const res = await approve(request.id, till, MANAGER);

    expect(res.statusCode).toBe(201);
    const rows = db
      .prepare(
        `SELECT id, name, device_type, origin, tenant_id, location_id, status, credential_hash,
           cloud_device_id, locator_hash, approved_by_employee_id
         FROM device WHERE id NOT IN (?, ?)`
      )
      .all(till['x-device-id'], kitchen['x-device-id']) as Array<Record<string, string | null>>;
    expect(rows).toHaveLength(1);
    const row = rows[0]!;
    // origin 'local' is the gateway's offline-minted origin: the heartbeat reports such a row as
    // offlinePaired and the cloud registers it under this id (components/terminal-report.ts).
    expect(row).toMatchObject({
      name: 'Kasa za šankom',
      device_type: 'pos',
      origin: 'local',
      tenant_id: TENANT,
      location_id: 'loc-a',
      status: 'active',
      cloud_device_id: null,
      locator_hash: null,
      // The approver is the employee of the VERIFIED assertion, for the cloud's audit log.
      approved_by_employee_id: 'emp-manager',
    });
    expect(row.id).toMatch(/^[0-9a-f-]{36}$/);
    expect(res.json()).toEqual({
      requestId: request.id,
      deviceId: row.id,
      name: 'Kasa za šankom',
      deviceType: 'pos',
    });
    // The credential belongs to the new device alone; the approving till never sees it.
    expect(res.body).not.toMatch(/credential/i);

    expect(store.findForRelay(request.id)).toMatchObject({
      status: 'approved',
      terminal_device_id: row.id,
    });

    // The device's own poll collects it exactly as a cloud approval: the redeem body shape.
    const poll = () =>
      app.inject({
        method: 'GET',
        url: `/api/pairing/requests/${request.id}`,
        remoteAddress: LAN_IP,
        headers: { 'x-pairing-secret': request.secret },
      });
    const collected = await poll();
    expect(collected.statusCode).toBe(200);
    const body = collected.json();
    expect(body).toMatchObject({
      status: 'approved',
      deviceType: 'pos',
      kitchenStationId: null,
      device: { id: row.id, name: 'Kasa za šankom', tenantId: TENANT, locationId: 'loc-a' },
    });
    expect(sha256Hex(body.credential)).toBe(row.credential_hash);
    expect((await poll()).json().status).toBe('collected');
  });

  it('a relayed request approved here owes the cloud a withdraw; one never relayed does not', async () => {
    const relayed = waiting();
    const local = waiting();
    store.markRelayed(relayed.id);

    expect((await approve(relayed.id, till, MANAGER)).statusCode).toBe(201);
    expect((await approve(local.id, till, MANAGER)).statusCode).toBe(201);

    expect(store.listWithdrawOwed()).toEqual([relayed.id]);
  });

  it('takes a name of at most 60 characters, the cap of an approval in the cloud', async () => {
    const long = waiting();
    const res = await approve(long.id, till, MANAGER, { name: 'x'.repeat(61) });
    expect(res.statusCode).toBe(400);
    expect(statusOf(long.id)).toBe('pending');
    expect((await approve(long.id, till, MANAGER, { name: 'x'.repeat(60) })).statusCode).toBe(201);
  });

  it('names the device by its suggestion when the manager leaves the name blank', async () => {
    const request = waiting('kds');

    const res = await approve(request.id, till, MANAGER, { name: '   ' });

    expect(res.statusCode).toBe(201);
    expect(res.json()).toMatchObject({ name: request.suggestedName, deviceType: 'kds' });
  });

  it('stores nothing for a request that already expired, and answers 404', async () => {
    const request = waiting();
    clock += 11 * 60 * 1000;

    const res = await approve(request.id, till, MANAGER);

    expect(res.statusCode).toBe(404);
    expect(res.json().error.code).toBe('PAIRING_REQUEST_NOT_FOUND');
    expect(deviceCount()).toBe(2);
  });

  it('approves a request once: a second approval stores no second device', async () => {
    const request = waiting();

    expect((await approve(request.id, till, MANAGER)).statusCode).toBe(201);
    const again = await approve(request.id, till, MANAGER);

    expect(again.statusCode).toBe(404);
    expect(deviceCount()).toBe(3);
  });
});
