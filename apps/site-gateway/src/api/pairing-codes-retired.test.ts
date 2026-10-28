import { PairingRequestStore } from '../components/pairing-requests.js';
import Fastify, { type FastifyInstance } from 'fastify';
import Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { runMigrations } from '../database/migrate.js';
import {
  DeviceAuthService,
  generateDeviceCredential,
  registerDeviceAuth,
  sha256Hex,
} from '../core/device-auth.js';
import { DevicePairingService } from '../components/device-pairing.js';
import type { Config } from '../config/index.js';
import { registerApiRoutes } from './routes.js';
import { GATEWAY_AJV_OPTIONS } from '../core/gateway.js';

/**
 * Tills and kitchen screens no longer type codes: they ask to be approved
 * (`POST /api/pairing/requests`). The three code routes are gone, not merely unused: a route that
 * is still registered is still a credential-free door on the LAN. Behind the real device-auth hook,
 * so "gone" is checked the way a device on the network would meet it.
 */

const TENANT = 'tenant-a';
const logger = { info() {}, warn() {}, error() {}, debug() {} } as any;
const config = {
  SITE_ID: 'site-test',
  TENANT_ID: TENANT,
  LOCATION_ID: 'loc-a',
} as unknown as Config;

const RETIRED = [
  { url: '/api/pairing/redeem', payload: { code: 'K7QM3XPA' } },
  { url: '/api/pairing/verify', payload: { code: '123456', deviceType: 'pos' } },
  { url: '/api/pairing/generate', payload: { deviceType: 'pos' } },
];

describe('typed pairing codes are retired on the gateway', () => {
  let db: Database.Database;
  let app: FastifyInstance;
  let pairing: DevicePairingService;
  let till: Record<string, string>;

  beforeEach(async () => {
    db = new Database(':memory:');
    runMigrations(db);
    pairing = new DevicePairingService(config, db, logger);
    app = Fastify({ ajv: { customOptions: { ...GATEWAY_AJV_OPTIONS } } });
    registerDeviceAuth(app, new DeviceAuthService(db, logger), logger, {});
    registerApiRoutes(app, db, logger, {} as never, {} as never, pairing, {} as never, {
      pairingRequests: new PairingRequestStore(db),
    });
    await app.ready();

    const credential = generateDeviceCredential();
    const id = '11111111-1111-4111-8111-111111111111';
    db.prepare(
      `INSERT INTO device (id, site_id, name, credential_hash, tenant_id, location_id, status,
         device_type, origin)
       VALUES (?, 'site-test', 'Kasa', ?, ?, 'loc-a', 'active', 'pos', 'cloud')`
    ).run(id, sha256Hex(credential), TENANT);
    till = { 'x-device-id': id, 'x-device-credential': credential };
  });

  afterEach(async () => {
    pairing.stop();
    await app.close();
    db.close();
  });

  const deviceCount = () =>
    (db.prepare('SELECT COUNT(*) AS c FROM device').get() as { c: number }).c;

  it.each(RETIRED)('POST $url answers 404 to a paired till', async ({ url, payload }) => {
    const res = await app.inject({ method: 'POST', url, headers: till, payload });
    expect(res.statusCode).toBe(404);
  });

  it.each(RETIRED)(
    'POST $url pairs nothing for a device with no credential',
    async ({ url, payload }) => {
      const before = deviceCount();
      const res = await app.inject({ method: 'POST', url, payload });
      // No longer exempt from device auth, so the default-deny hook answers before routing.
      expect([401, 404]).toContain(res.statusCode);
      expect(res.body).not.toMatch(/credential"\s*:\s*"[0-9a-f]{64}/);
      expect(deviceCount()).toBe(before);
    }
  );

  it('the approval request route is what remains for a new device', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/api/pairing/requests',
      remoteAddress: '192.168.1.20',
      payload: { deviceType: 'pos' },
    });
    // Registered and reachable without a credential (unlinked here, so it refuses honestly).
    expect(res.statusCode).not.toBe(404);
    expect(res.statusCode).not.toBe(401);
  });
});
