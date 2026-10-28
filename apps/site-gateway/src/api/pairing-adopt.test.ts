import { PairingRequestStore } from '../components/pairing-requests.js';
import Fastify, { type FastifyInstance } from 'fastify';
import Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { runMigrations } from '../database/migrate.js';
import { DeviceAuthService, registerDeviceAuth, sha256Hex } from '../core/device-auth.js';
import { PairingAttemptLimiter } from '../core/pairing-rate-limit.js';
import { DevicePairingService } from '../components/device-pairing.js';
import { registerApiRoutes } from './routes.js';
import { GATEWAY_AJV_OPTIONS } from '../core/gateway.js';
import type { Config } from '../config/index.js';

/**
 * POST /api/pairing/adopt: the gateway moved to a new address (DHCP), and a terminal the cloud
 * registered (an owner's approval) opens the app there with no credential on that origin. It
 * proves itself with its locator token and gets a fresh credential; the old one stops working.
 *
 * The terminal row is stored exactly the way the relay stores an approval
 * (DevicePairingService.storeCloudTerminal), so these tests cover the row the route really meets.
 */

const CLOUD_TERMINAL_ID = '11111111-2222-4333-8444-555555555555';
/** The cloud mints a locator as 32 random bytes in hex (onboarding LOCATOR_RE). */
const LOCATOR_TOKEN = 'a1'.repeat(32);

/** Everything logged, serialised, so a test can prove a secret never reached the log. */
const logged: string[] = [];
const record =
  () =>
  (...args: unknown[]) => {
    logged.push(JSON.stringify(args));
  };
const logger = { info: record(), warn: record(), error: record(), debug: record() } as any;

function makeConfig(): Config {
  return {
    SITE_ID: 'site-test',
    TENANT_ID: 'tenant-a',
    LOCATION_ID: 'loc-a',
    dataDir: '.',
  } as unknown as Config;
}

describe('POST /api/pairing/adopt (the gateway moved to a new address)', () => {
  let db: Database.Database;
  let app: FastifyInstance;
  let limiter: PairingAttemptLimiter;
  let pairing: DevicePairingService;
  /** The credential the approval handed the kitchen screen. */
  let original: string;

  beforeEach(async () => {
    db = new Database(':memory:');
    runMigrations(db);
    limiter = new PairingAttemptLimiter({ maxPerClient: 3 });
    pairing = new DevicePairingService(makeConfig(), db, logger);
    app = Fastify({ ajv: { customOptions: { ...GATEWAY_AJV_OPTIONS } } });
    registerDeviceAuth(app, new DeviceAuthService(db, logger), logger, {});
    registerApiRoutes(app, db, logger, {} as never, {} as never, pairing, {} as never, {
      pairingRequests: new PairingRequestStore(db),
      pairingLimiter: limiter,
      // Linked, so a pairing request reaches the shared limiter (an unlinked gateway refuses first).
      isCloudLinked: () => true,
    });
    await app.ready();

    const stored = pairing.storeCloudTerminal({
      deviceId: CLOUD_TERMINAL_ID,
      deviceType: 'kds',
      name: 'Kuhinjski ekran 1',
      kitchenStationId: 'station-1',
      tenantId: 'tenant-a',
      locationId: 'loc-a',
      locatorToken: LOCATOR_TOKEN,
    });
    if (!stored.ok) throw new Error('could not store the approved terminal');
    original = stored.credential;
  });

  afterEach(async () => {
    pairing.stop();
    await app.close();
    db.close();
  });

  const rows = () => db.prepare('SELECT * FROM device').all() as any[];
  // The stored terminal is a kitchen screen, so its app says so (adopt.ts in kds-web).
  const adopt = (payload: Record<string, unknown>, expectedType: string | null = 'kds') =>
    app.inject({
      method: 'POST',
      url: '/api/pairing/adopt',
      payload: (expectedType ? { ...payload, expectedType } : payload) as never,
    });
  const asDevice = (id: string, credential: string) =>
    app.inject({
      method: 'GET',
      url: '/api/pairing/devices',
      headers: { 'x-device-id': id, 'x-device-credential': credential },
    });

  it('an approval stores only the SHA-256 of the locator token, and the station', () => {
    const [row] = rows();
    expect(row.locator_hash).toBe(sha256Hex(LOCATOR_TOKEN));
    expect(row.kitchen_station_id).toBe('station-1');
    expect(JSON.stringify(row)).not.toContain(LOCATOR_TOKEN);
  });

  it('rotates the credential: the new one works, the old one stops working', async () => {
    expect((await asDevice(CLOUD_TERMINAL_ID, original)).statusCode).toBe(200);

    const res = await adopt({ locatorToken: LOCATOR_TOKEN });
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.device.id).toBe(CLOUD_TERMINAL_ID);
    expect(body.device.tenantId).toBe('tenant-a');
    expect(body.device.locationId).toBe('loc-a');
    expect(body.deviceType).toBe('kds');
    expect(body.kitchenStationId).toBe('station-1');
    expect(body.credential).toMatch(/^[0-9a-f]{64}$/);
    expect(body.credential).not.toBe(original);
    expect(rows()[0].credential_hash).toBe(sha256Hex(body.credential));

    expect((await asDevice(CLOUD_TERMINAL_ID, body.credential)).statusCode).toBe(200);
    expect((await asDevice(CLOUD_TERMINAL_ID, original)).statusCode).toBe(401);
  });

  it('an unknown token gets the same refusal as every other refused adoption', async () => {
    const unknown = await adopt({ locatorToken: 'b2'.repeat(32) });
    const wrongType = await adopt({ locatorToken: LOCATOR_TOKEN }, 'pos');
    expect(unknown.statusCode).toBe(400);
    expect(unknown.json()).toEqual(wrongType.json());
    expect(unknown.json().error.code).toBe('INVALID_CODE');
    expect(unknown.json().credential).toBeUndefined();
  });

  it("a kitchen screen's token presented by a till is refused before anything rotates", async () => {
    const before = rows()[0].credential_hash;

    const res = await adopt({ locatorToken: LOCATOR_TOKEN }, 'pos');

    expect(res.statusCode).toBe(400);
    expect(res.json().error.code).toBe('INVALID_CODE');
    expect(rows()[0].credential_hash).toBe(before);
    // The kitchen screen's own credential still works.
    expect((await asDevice(CLOUD_TERMINAL_ID, original)).statusCode).toBe(200);
  });

  it('an adopt that names no type, or an unknown one, is refused', async () => {
    const before = rows()[0].credential_hash;
    for (const type of [null, 'mobile', 'KDS']) {
      const res = await adopt({ locatorToken: LOCATOR_TOKEN }, type);
      expect(res.statusCode).toBe(400);
      expect(res.json().error.code).toBe('INVALID_CODE');
    }
    expect(rows()[0].credential_hash).toBe(before);
  });

  it('a revoked terminal cannot adopt, and keeps no credential', async () => {
    await pairing.removeDevice(CLOUD_TERMINAL_ID);
    const res = await adopt({ locatorToken: LOCATOR_TOKEN });
    expect(res.statusCode).toBe(400);
    expect(res.json().error.code).toBe('INVALID_CODE');
    expect(rows()[0].credential_hash).toBeNull();
  });

  it.each([
    ['missing', undefined],
    ['empty', ''],
    ['a number', 12],
    ['an object', { $ne: '' }],
    ['too long', 'a'.repeat(500)],
  ])('a malformed token (%s) is refused like an unknown one', async (_label, token) => {
    const res = await adopt(token === undefined ? {} : { locatorToken: token });
    expect(res.statusCode).toBe(400);
    expect(res.json().error.code).toBe('INVALID_CODE');
  });

  it('failures share the pairing limiter, and a success gives its slot back', async () => {
    expect((await adopt({ locatorToken: LOCATOR_TOKEN })).statusCode).toBe(200);
    for (let i = 0; i < 3; i++) {
      expect((await adopt({ locatorToken: 'c3'.repeat(32) })).statusCode).toBe(400);
    }
    // maxPerClient is 3: the success did not count, the three failures did.
    const blocked = await adopt({ locatorToken: LOCATOR_TOKEN });
    expect(blocked.statusCode).toBe(429);
    expect(blocked.headers['retry-after']).toBeDefined();
    // ...and the same budget now refuses a new device asking to be approved, too.
    const ask = await app.inject({
      method: 'POST',
      url: '/api/pairing/requests',
      remoteAddress: '127.0.0.1',
      payload: { deviceType: 'pos' },
    });
    expect(ask.statusCode).toBe(429);
  });

  it('never logs the locator token', async () => {
    logged.length = 0;
    await adopt({ locatorToken: LOCATOR_TOKEN });
    await adopt({ locatorToken: 'd4'.repeat(32) });
    expect(logged.length).toBeGreaterThan(0);
    expect(logged.join('\n')).not.toContain(LOCATOR_TOKEN);
    expect(logged.join('\n')).not.toContain('d4'.repeat(32));
  });

  it('is reachable without a device credential', async () => {
    const res = await adopt({ locatorToken: LOCATOR_TOKEN });
    expect(res.statusCode).not.toBe(401);
    expect(res.statusCode).toBe(200);
  });
});
