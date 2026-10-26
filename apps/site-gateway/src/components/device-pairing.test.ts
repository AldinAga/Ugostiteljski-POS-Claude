import Fastify, { type FastifyInstance } from 'fastify';
import Database from 'better-sqlite3';
import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { runMigrations } from '../database/migrate.js';
import {
  DeviceAuthService,
  generateDeviceCredential,
  registerDeviceAuth,
  sha256Hex,
} from '../core/device-auth.js';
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

  /** A paired device as the gateway stores it; returns the headers it would present. */
  function pairedCaller(deviceType: string | null) {
    const id = randomUUID();
    const credential = generateDeviceCredential();
    db.prepare(
      `INSERT INTO device (id, site_id, name, credential_hash, tenant_id, location_id, status,
                           device_type, origin)
       VALUES (?, 'site-test', 'Uređaj', ?, 'tenant-a', 'loc-a', 'active', ?, 'cloud')`
    ).run(id, sha256Hex(credential), deviceType);
    return { 'x-device-id': id, 'x-device-credential': credential };
  }
  const generateAs = (headers: Record<string, string>, payload: Record<string, unknown>) =>
    app.inject({ method: 'POST', url: '/api/pairing/generate', headers, payload });
  const liveCodes = () =>
    (
      db
        .prepare("SELECT COUNT(*) AS n FROM local_config WHERE key LIKE 'pairing_code_%'")
        .get() as {
        n: number;
      }
    ).n;

  describe('who may mint a code', () => {
    it('a till may make a till code and a kitchen-screen code', async () => {
      const till = pairedCaller('pos');
      expect((await generateAs(till, { deviceType: 'pos' })).statusCode).toBe(200);
      expect((await generateAs(till, { deviceType: 'kds' })).statusCode).toBe(200);
    });

    it('a kitchen screen is refused with 403 and a Serbian message, and no code is made', async () => {
      const res = await generateAs(pairedCaller('kds'), { deviceType: 'pos' });
      expect(res.statusCode).toBe(403);
      expect(res.json()).toEqual({
        error: {
          code: 'PAIRING_NOT_ALLOWED',
          message: 'Kod za novi uređaj može da napravi samo kasa.',
        },
      });
      expect(liveCodes()).toBe(0);
    });

    it('a device with no recorded type (an older pairing) is refused too', async () => {
      const res = await generateAs(pairedCaller(null), { deviceType: 'pos' });
      expect(res.statusCode).toBe(403);
      expect(res.json().error.code).toBe('PAIRING_NOT_ALLOWED');
    });

    it('a till may not make a mobile code, but the operator may', async () => {
      const refused = await generateAs(pairedCaller('pos'), { deviceType: 'mobile' });
      expect(refused.statusCode).toBe(403);
      expect(refused.json().error.code).toBe('PAIRING_TYPE_NOT_ALLOWED');
      expect(liveCodes()).toBe(0);

      const operator = await generateAs(
        { 'x-gateway-admin-token': 'op-token' },
        {
          deviceType: 'mobile',
        }
      );
      expect(operator.statusCode).toBe(200);
    });

    it('the operator token is still allowed for a till and a kitchen screen', async () => {
      const op = { 'x-gateway-admin-token': 'op-token' };
      expect((await generateAs(op, { deviceType: 'pos' })).statusCode).toBe(200);
      expect((await generateAs(op, { deviceType: 'kds' })).statusCode).toBe(200);
    });

    it('a 6th live code is refused, and an expired code stops counting', async () => {
      const till = pairedCaller('pos');
      for (let i = 0; i < 5; i += 1) {
        expect((await generateAs(till, { deviceType: 'pos' })).statusCode).toBe(200);
      }
      const sixth = await generateAs(till, { deviceType: 'pos' });
      expect(sixth.statusCode).toBe(403);
      expect(sixth.json()).toEqual({
        error: {
          code: 'TOO_MANY_LIVE_CODES',
          message:
            'Već postoji 5 važećih kodova. Iskoristite ih ili sačekajte da isteknu, pa pokušajte ponovo.',
        },
      });
      expect(liveCodes()).toBe(5);

      vi.useFakeTimers({ toFake: ['Date'] });
      try {
        vi.setSystemTime(Date.now() + 6 * 60_000);
        expect((await generateAs(till, { deviceType: 'pos' })).statusCode).toBe(200);
      } finally {
        vi.useRealTimers();
      }
    });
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

describe('the pairing log', () => {
  it('a generated code is logged with its type and expiry, never the code itself', async () => {
    const lines: string[] = [];
    const record = (...args: unknown[]) => {
      lines.push(JSON.stringify(args));
    };
    const capture = { info: record, warn: record, error: record, debug: record } as any;
    const db = new Database(':memory:');
    runMigrations(db);
    const pairing = new DevicePairingService(makeConfig(), db, capture);
    const { code } = await pairing.generatePairingCode('kds');
    const generated = lines.find((l) => l.includes('Generated pairing code'));
    expect(generated).toBeDefined();
    expect(generated).toContain('kds');
    expect(generated).toContain('expiresAt');
    expect(lines.join('\n')).not.toContain(code);
    pairing.stop();
    db.close();
  });
});
