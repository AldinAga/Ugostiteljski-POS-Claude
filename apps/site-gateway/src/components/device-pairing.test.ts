import Fastify, { type FastifyInstance } from 'fastify';
import Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { runMigrations } from '../database/migrate.js';
import { DeviceAuthService, registerDeviceAuth } from '../core/device-auth.js';
import { PairingAttemptLimiter } from '../core/pairing-rate-limit.js';
import { GATEWAY_AJV_OPTIONS } from '../core/gateway.js';
import { registerApiRoutes } from '../api/routes.js';
import { DevicePairingService } from './device-pairing.js';
import { buildTerminalReport } from './terminal-report.js';
import type { Config } from '../config/index.js';

/**
 * The 6-digit code a manager makes on an already paired till while the internet is down. The
 * device it creates must be reportable to the cloud later (Task 20), so the row has to carry what
 * that report needs: a UUID id, the type chosen when the code was made, and origin 'local'.
 */

const logger = {
  info: () => {},
  warn: () => {},
  error: () => {},
  debug: () => {},
} as any;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

function makeConfig(): Config {
  return {
    SITE_ID: 'site-test',
    TENANT_ID: 'tenant-a',
    LOCATION_ID: 'loc-a',
    dataDir: '.',
  } as unknown as Config;
}

describe('offline pairing with a 6-digit code', () => {
  let db: Database.Database;
  let pairing: DevicePairingService;
  let app: FastifyInstance;

  beforeEach(async () => {
    db = new Database(':memory:');
    runMigrations(db);
    pairing = new DevicePairingService(makeConfig(), db, logger);
    app = Fastify({ ajv: { customOptions: { ...GATEWAY_AJV_OPTIONS } } });
    // The generate route is reached by a paired device or the operator token; the unit under test
    // here is what the route does with the body, so the operator token stands in for the device.
    registerDeviceAuth(app, new DeviceAuthService(db, logger), logger, {
      adminToken: 'op-token',
    } as never);
    registerApiRoutes(app, db, logger, {} as never, {} as never, pairing, {} as never, {
      pairingLimiter: new PairingAttemptLimiter({ maxPerClient: 20 }),
    });
    await app.ready();
  });

  afterEach(async () => {
    pairing.stop();
    await app.close();
    db.close();
  });

  const rows = () => db.prepare('SELECT * FROM device').all() as any[];

  async function generate(deviceType: 'pos' | 'kds'): Promise<string> {
    const res = await app.inject({
      method: 'POST',
      url: '/api/pairing/generate',
      headers: { 'x-gateway-admin-token': 'op-token' },
      payload: { deviceType },
    });
    expect(res.statusCode).toBe(200);
    return res.json().code as string;
  }

  it('an offline-paired device keeps the chosen type and is reported as offlinePaired', async () => {
    const code = await generate('kds');

    const result = await pairing.verifyPairingCode(code, 'Šank');

    expect(result.success).toBe(true);
    const [row] = rows();
    expect(rows()).toHaveLength(1);
    expect(row.id).toMatch(UUID);
    expect(row.id.startsWith('dev-')).toBe(false);
    expect(row.device_type).toBe('kds');
    expect(row.origin).toBe('local');
    expect(row.cloud_device_id).toBeNull();

    const report = buildTerminalReport(db, logger);
    expect(report.legacyTerminalCount).toBe(0);
    expect(report.terminals).toEqual([
      expect.objectContaining({
        id: row.id,
        offlinePaired: { deviceType: 'kds', name: 'Šank' },
      }),
    ]);
  });

  it('a till code stores a till, and an unnamed device still gets a name the cloud accepts', async () => {
    const code = await generate('pos');

    await pairing.verifyPairingCode(code);

    const report = buildTerminalReport(db, logger);
    expect(report.terminals).toHaveLength(1);
    expect(report.terminals[0]!.offlinePaired?.deviceType).toBe('pos');
    expect(report.terminals[0]!.offlinePaired?.name.trim()).not.toBe('');
  });

  it('verify tells the screen which type the code was made for', async () => {
    const code = await generate('kds');
    const res = await app.inject({ method: 'POST', url: '/api/pairing/verify', payload: { code } });
    expect(res.statusCode).toBe(200);
    expect(res.json().deviceType).toBe('kds');
    expect(res.json().device.id).toMatch(UUID);
  });

  it('a screen of another type is refused, stores nothing and leaves the code usable', async () => {
    const code = await generate('kds');

    const refused = await app.inject({
      method: 'POST',
      url: '/api/pairing/verify',
      payload: { code, deviceType: 'pos' },
    });
    expect(refused.statusCode).toBe(400);
    expect(refused.json().error.code).toBe('DEVICE_TYPE_MISMATCH');
    expect(rows()).toHaveLength(0);

    // Control: the same code works on the right kind of screen, so the refusal above was the
    // type check and not a code that could never be redeemed.
    const accepted = await app.inject({
      method: 'POST',
      url: '/api/pairing/verify',
      payload: { code, deviceType: 'kds' },
    });
    expect(accepted.statusCode).toBe(200);
    expect(rows()).toHaveLength(1);
  });
});
