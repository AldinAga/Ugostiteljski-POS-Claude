import Fastify, { type FastifyInstance } from 'fastify';
import Database from 'better-sqlite3';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { runMigrations } from '../database/migrate.js';
import { DeviceAuthService, registerDeviceAuth, sha256Hex } from '../core/device-auth.js';
import { PairingAttemptLimiter } from '../core/pairing-rate-limit.js';
import { DevicePairingService } from '../components/device-pairing.js';
import { HttpTerminalClaimClient } from '../components/cloud-terminal-claim.js';
import { registerApiRoutes } from './routes.js';
import { GATEWAY_AJV_OPTIONS } from '../core/gateway.js';
import type { Config } from '../config/index.js';

/**
 * A till or kitchen screen types its code on the gateway; the gateway claims it at the cloud and
 * hands the device a credential of its own. The cloud here is a REAL http server with the one
 * property that matters for these tests: a code is good exactly once, like cloud-api's claim.
 */

const GATEWAY_ID = 'gw-cloud-id';
const GATEWAY_CREDENTIAL = 'gateway-secret';
const CLOUD_TERMINAL_ID = '11111111-2222-4333-8444-555555555555';
const GOOD_CODE = 'K7QM3XPA';
const OTHER_LOCATION_CODE = 'ZZZZ2222';
/** The cloud spends this code but answers 2xx with a body nobody can read. */
const UNREADABLE_CODE = 'UNRD2222';
/** The cloud hands back a terminal of another tenant. */
const FOREIGN_TENANT_CODE = 'FRGN2222';
/** The cloud mints a locator as 32 random bytes in hex (onboarding LOCATOR_RE). */
const LOCATOR_TOKEN = 'a1'.repeat(32);

interface FakeCloud {
  baseUrl: string;
  claims: Array<{ code: string; name?: string; headers: http.IncomingHttpHeaders }>;
  close: () => Promise<void>;
}

async function startFakeCloud(): Promise<FakeCloud> {
  const live = new Set<string>([GOOD_CODE, UNREADABLE_CODE, FOREIGN_TENANT_CODE]);
  const claims: FakeCloud['claims'] = [];
  const server = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => (raw += c));
    req.on('end', () => {
      // A real cloud takes time; a burst of parallel requests only races if the answer is slow.
      const send = (status: number, body: unknown, raw?: string) => {
        setTimeout(() => {
          res.statusCode = status;
          res.setHeader('content-type', 'application/json');
          res.end(raw ?? JSON.stringify(body));
        }, 40);
      };
      if (req.url !== '/api/v1/devices/pairing-codes/claim-terminal' || req.method !== 'POST') {
        return send(404, {});
      }
      if (
        req.headers['x-device-id'] !== GATEWAY_ID ||
        req.headers['x-device-credential'] !== GATEWAY_CREDENTIAL
      ) {
        return send(401, { message: 'no' });
      }
      const body = JSON.parse(raw) as { code: string; name?: string };
      claims.push({ code: body.code, name: body.name, headers: req.headers });
      if (body.code === OTHER_LOCATION_CODE) {
        return send(400, { code: 'CODE_OTHER_LOCATION', message: 'cloud text' });
      }
      if (!live.delete(body.code)) {
        return send(400, { code: 'INVALID_CODE', message: 'cloud text' });
      }
      if (body.code === UNREADABLE_CODE) return send(201, null, '<html>not a claim');
      return send(201, {
        deviceId: CLOUD_TERMINAL_ID,
        deviceType: 'kds',
        name: 'Kuhinjski ekran 1',
        kitchenStationId: 'station-1',
        tenantId: body.code === FOREIGN_TENANT_CODE ? 'tenant-b' : 'tenant-a',
        locationId: 'loc-a',
        locatorToken: LOCATOR_TOKEN,
      });
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const port = (server.address() as AddressInfo).port;
  return {
    baseUrl: `http://127.0.0.1:${port}/api/v1`,
    claims,
    close: async () => {
      server.closeAllConnections();
      await new Promise<void>((r) => server.close(() => r()));
    },
  };
}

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

describe('POST /api/pairing/redeem', () => {
  let cloud: FakeCloud;
  let db: Database.Database;
  let app: FastifyInstance;
  let limiter: PairingAttemptLimiter;
  let pairing: DevicePairingService;

  async function build(baseUrl: string, linked = true) {
    db = new Database(':memory:');
    runMigrations(db);
    limiter = new PairingAttemptLimiter({ maxPerClient: 3 });
    pairing = new DevicePairingService(
      makeConfig(),
      db,
      logger,
      linked
        ? new HttpTerminalClaimClient({
            baseUrl,
            deviceId: GATEWAY_ID,
            deviceCredential: GATEWAY_CREDENTIAL,
            timeoutMs: 2000,
          })
        : undefined
    );
    app = Fastify({ ajv: { customOptions: { ...GATEWAY_AJV_OPTIONS } } });
    registerDeviceAuth(app, new DeviceAuthService(db, logger), logger, {});
    registerApiRoutes(app, db, logger, {} as never, {} as never, pairing, {} as never, {
      pairingLimiter: limiter,
    });
    await app.ready();
  }

  beforeEach(async () => {
    cloud = await startFakeCloud();
    await build(cloud.baseUrl);
  });

  afterEach(async () => {
    pairing.stop();
    await app.close();
    await cloud.close();
    db.close();
  });

  const redeem = (payload: unknown) =>
    app.inject({ method: 'POST', url: '/api/pairing/redeem', payload: payload as never });
  const rows = () => db.prepare('SELECT * FROM device').all() as any[];

  it('stores the cloud device id with a local credential hash', async () => {
    const res = await redeem({ code: GOOD_CODE, name: 'Kuhinja' });
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.device.id).toBe(CLOUD_TERMINAL_ID);
    expect(body.deviceType).toBe('kds');
    expect(body.kitchenStationId).toBe('station-1');
    expect(body.locatorToken).toBe(LOCATOR_TOKEN);
    expect(typeof body.credential).toBe('string');
    expect(body.credential).toMatch(/^[0-9a-f]{64}$/);

    const stored = rows();
    expect(stored).toHaveLength(1);
    expect(stored[0].id).toBe(CLOUD_TERMINAL_ID);
    expect(stored[0].cloud_device_id).toBe(CLOUD_TERMINAL_ID);
    expect(stored[0].origin).toBe('cloud');
    expect(stored[0].device_type).toBe('kds');
    expect(stored[0].tenant_id).toBe('tenant-a');
    expect(stored[0].location_id).toBe('loc-a');
    expect(stored[0].credential_hash).toBe(sha256Hex(body.credential));
    // The digest and the plaintext never leave the gateway in the device object.
    expect(JSON.stringify(body.device)).not.toContain(stored[0].credential_hash);
    expect(JSON.stringify(body.device)).not.toContain(body.credential);
  });

  it('sends the cloud the normalised code under the gateway credential', async () => {
    await redeem({ code: ' k7qm-3xpa ', name: 'Kuhinja' });
    expect(cloud.claims).toHaveLength(1);
    expect(cloud.claims[0]!.code).toBe(GOOD_CODE);
    expect(cloud.claims[0]!.name).toBe('Kuhinja');
  });

  it('answers 503 with the Serbian message when the cloud is down, and stores nothing', async () => {
    await cloud.close();
    const res = await redeem({ code: GOOD_CODE });
    expect(res.statusCode).toBe(503);
    expect(res.json().error.code).toBe('CLOUD_UNREACHABLE');
    expect(res.json().error.message).toBe(
      'Nema veze sa oblakom. Proverite internet gateway-a ili zamolite menadžera da doda uređaj sa već povezane kase.'
    );
    expect(rows()).toHaveLength(0);
    // Restart so afterEach can close cleanly.
    cloud = await startFakeCloud();
  });

  it('a code for another restaurant shows the other-location copy', async () => {
    const res = await redeem({ code: OTHER_LOCATION_CODE });
    expect(res.statusCode).toBe(400);
    expect(res.json().error.code).toBe('CODE_OTHER_LOCATION');
    expect(res.json().error.message).toBe(
      'Ovaj kod je napravljen za drugi lokal. U Upravljanju lokalom ovog lokala napravite novi kod.'
    );
    expect(rows()).toHaveLength(0);
  });

  it('an unknown code is INVALID_CODE and stores nothing', async () => {
    const res = await redeem({ code: 'ABCD2345' });
    expect(res.statusCode).toBe(400);
    expect(res.json()).toEqual({
      error: {
        code: 'INVALID_CODE',
        message: 'Kod nije ispravan ili je istekao. U Upravljanju lokalom napravite novi.',
      },
    });
    expect(rows()).toHaveLength(0);
  });

  it('invalid codes count toward the rate limiter, and a blocked client never reaches the cloud', async () => {
    for (let i = 0; i < 3; i++) {
      expect((await redeem({ code: 'ABCD2345' })).statusCode).toBe(400);
    }
    const before = cloud.claims.length;
    const blocked = await redeem({ code: GOOD_CODE });
    expect(blocked.statusCode).toBe(429);
    expect(blocked.headers['retry-after']).toBeDefined();
    expect(cloud.claims.length).toBe(before);
    expect(rows()).toHaveLength(0);
  });

  it('the limiter is shared with /verify', async () => {
    for (let i = 0; i < 3; i++) {
      await app.inject({ method: 'POST', url: '/api/pairing/verify', payload: { code: '000000' } });
    }
    const res = await redeem({ code: GOOD_CODE });
    expect(res.statusCode).toBe(429);
  });

  it.each([
    ['too short', 'ABC'],
    ['too long', 'ABCD2345ABCD2345'],
    ['wrong characters', 'ABCD-23!5'],
    ['empty', ''],
    ['a number', 12345678],
    ['an object', { $ne: '' }],
    ['missing', undefined],
  ])(
    'a malformed code (%s) never reaches the cloud, answers like an unknown code and is counted',
    async (_label, code) => {
      const unknown = await redeem({ code: 'ABCD2345' });
      const res = await redeem(code === undefined ? {} : { code });
      expect(res.statusCode).toBe(unknown.statusCode);
      expect(res.json()).toEqual(unknown.json());
      // Only the well-formed unknown code was sent to the cloud.
      expect(cloud.claims.map((c) => c.code)).toEqual(['ABCD2345']);
      // Both failures were counted (maxPerClient is 3): one more reaches the limit.
      await redeem({ code: 'ABCD2345' });
      expect((await redeem({ code: GOOD_CODE })).statusCode).toBe(429);
    }
  );

  it('a parallel burst cannot out-run the limiter: at most maxPerClient reach the cloud', async () => {
    const burst = await Promise.all(
      Array.from({ length: 12 }, (_, i) => redeem({ code: `ABC${i}2345`.slice(0, 8) }))
    );
    // maxPerClient is 3: the rest are refused before the cloud is asked.
    expect(cloud.claims.length).toBeLessThanOrEqual(3);
    expect(burst.filter((r) => r.statusCode === 429).length).toBe(9);
  });

  it('a successful redeem gives its slot back', async () => {
    expect((await redeem({ code: GOOD_CODE })).statusCode).toBe(200);
    const statuses: number[] = [];
    for (let i = 0; i < 5; i++) statuses.push((await redeem({ code: 'ABCD2345' })).statusCode);
    expect(statuses).toEqual([400, 400, 400, 429, 429]);
    // The success gave its slot back, so exactly 3 wrong guesses were admitted (1 + 3 claims).
    expect(cloud.claims.length).toBe(4);
  });

  it('a 2xx with an unreadable body is reported as a spent code, not as an outage', async () => {
    const res = await redeem({ code: UNREADABLE_CODE });
    expect(res.statusCode).toBe(500);
    expect(res.json().error.code).toBe('LOCAL_STORE_FAILED');
    expect(res.json().error.message).toContain('Kod je potrošen');
    expect(res.json().credential).toBeUndefined();
    expect(rows()).toHaveLength(0);
  });

  it('refuses a claim for another tenant, stores nothing and returns no credential', async () => {
    const res = await redeem({ code: FOREIGN_TENANT_CODE });
    expect(res.statusCode).toBe(502);
    expect(res.json().error.code).toBe('CLOUD_CLAIM_MISMATCH');
    expect(res.json().error.message).toContain('Kod je potrošen');
    expect(res.json().credential).toBeUndefined();
    expect(rows()).toHaveLength(0);
  });

  it('a code redeemed twice gives one terminal', async () => {
    const first = await redeem({ code: GOOD_CODE });
    const second = await redeem({ code: GOOD_CODE });
    expect(first.statusCode).toBe(200);
    expect(second.statusCode).toBe(400);
    expect(second.json().error.code).toBe('INVALID_CODE');
    expect(second.json().credential).toBeUndefined();
    expect(rows()).toHaveLength(1);
  });

  it('two redeems in flight at once give one terminal', async () => {
    const [a, b] = await Promise.all([redeem({ code: GOOD_CODE }), redeem({ code: GOOD_CODE })]);
    expect([a.statusCode, b.statusCode].sort()).toEqual([200, 400]);
    expect(rows()).toHaveLength(1);
  });

  it('never replaces an existing terminal when the cloud id is already stored', async () => {
    // A replayed claim for an id the gateway already holds (a faulty cloud, a repeated answer)
    // must not overwrite the credential of the terminal that is already paired.
    const oldHash = sha256Hex('old-credential');
    db.prepare(
      `INSERT INTO device (id, site_id, name, credential_hash, tenant_id, location_id, status, origin, cloud_device_id)
       VALUES (?, 'site-test', 'old', ?, 'tenant-a', 'loc-a', 'active', 'cloud', ?)`
    ).run(CLOUD_TERMINAL_ID, oldHash, CLOUD_TERMINAL_ID);

    const res = await redeem({ code: GOOD_CODE });
    expect(res.statusCode).toBe(500);
    expect(res.json().credential).toBeUndefined();
    const after = db.prepare('SELECT credential_hash FROM device').all() as any[];
    expect(after).toHaveLength(1);
    expect(after[0].credential_hash).toBe(oldHash);
  });

  it('a failed local insert after a successful claim is a 500 with an honest message and no credential', async () => {
    db.exec('DROP TABLE device');
    const res = await redeem({ code: GOOD_CODE });
    expect(res.statusCode).toBe(500);
    expect(res.json().error.code).toBe('LOCAL_STORE_FAILED');
    expect(res.json().error.message).toContain('Kod je potrošen');
    expect(res.json().credential).toBeUndefined();
  });

  it('the paired terminal then authenticates on a protected route; a wrong credential does not', async () => {
    const body = (await redeem({ code: GOOD_CODE })).json();
    const ok = await app.inject({
      method: 'GET',
      url: '/api/pairing/devices',
      headers: { 'x-device-id': body.device.id, 'x-device-credential': body.credential },
    });
    expect(ok.statusCode).toBe(200);
    const bad = await app.inject({
      method: 'GET',
      url: '/api/pairing/devices',
      headers: { 'x-device-id': body.device.id, 'x-device-credential': 'f'.repeat(64) },
    });
    expect(bad.statusCode).toBe(401);
  });

  it('answers 503 GATEWAY_NOT_LINKED and does not count a failure when the gateway has no cloud identity', async () => {
    pairing.stop();
    await app.close();
    db.close();
    await build(cloud.baseUrl, false);
    const res = await redeem({ code: GOOD_CODE });
    expect(res.statusCode).toBe(503);
    expect(res.json().error.code).toBe('GATEWAY_NOT_LINKED');
    // Staff never read "admin": the gateway's own page is where it is linked.
    expect(res.json().error.message).toBe(
      'Gateway nije povezan sa oblakom, pa ne može da primi kod. Povežite ga na stranici gateway-a.'
    );
    expect(res.json().error.message).not.toMatch(/admin/i);
    expect(cloud.claims).toHaveLength(0);
  });

  it('answers 503 (not a lie about the code) when the cloud rejects the gateway itself', async () => {
    pairing.stop();
    await app.close();
    db.close();
    db = new Database(':memory:');
    runMigrations(db);
    pairing = new DevicePairingService(
      makeConfig(),
      db,
      logger,
      new HttpTerminalClaimClient({
        baseUrl: cloud.baseUrl,
        deviceId: GATEWAY_ID,
        deviceCredential: 'wrong',
        timeoutMs: 2000,
      })
    );
    app = Fastify({ ajv: { customOptions: { ...GATEWAY_AJV_OPTIONS } } });
    registerDeviceAuth(app, new DeviceAuthService(db, logger), logger, {});
    registerApiRoutes(app, db, logger, {} as never, {} as never, pairing, {} as never, {
      pairingLimiter: limiter,
    });
    await app.ready();
    const res = await redeem({ code: GOOD_CODE });
    expect(res.statusCode).toBe(503);
    expect(res.json().error.code).toBe('GATEWAY_REJECTED');
    expect(rows()).toHaveLength(0);
  });

  describe('POST /api/pairing/adopt (the gateway moved to a new address)', () => {
    // The fake cloud's terminal is a kitchen screen, so its app says so (adopt.ts in kds-web).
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

    it('a redeem stores only the SHA-256 of the locator token, and the station', async () => {
      await redeem({ code: GOOD_CODE });
      const [row] = rows();
      expect(row.locator_hash).toBe(sha256Hex(LOCATOR_TOKEN));
      expect(row.kitchen_station_id).toBe('station-1');
      expect(JSON.stringify(row)).not.toContain(LOCATOR_TOKEN);
    });

    it('rotates the credential: the new one works, the old one stops working', async () => {
      const paired = (await redeem({ code: GOOD_CODE })).json();
      const res = await adopt({ locatorToken: LOCATOR_TOKEN });
      expect(res.statusCode).toBe(200);
      const body = res.json();
      expect(body.device.id).toBe(CLOUD_TERMINAL_ID);
      expect(body.device.tenantId).toBe('tenant-a');
      expect(body.device.locationId).toBe('loc-a');
      expect(body.deviceType).toBe('kds');
      expect(body.kitchenStationId).toBe('station-1');
      expect(body.credential).toMatch(/^[0-9a-f]{64}$/);
      expect(body.credential).not.toBe(paired.credential);
      expect(rows()[0].credential_hash).toBe(sha256Hex(body.credential));

      expect((await asDevice(CLOUD_TERMINAL_ID, body.credential)).statusCode).toBe(200);
      expect((await asDevice(CLOUD_TERMINAL_ID, paired.credential)).statusCode).toBe(401);
    });

    it('an unknown token gets the same refusal as an invalid code', async () => {
      await redeem({ code: GOOD_CODE });
      const unknownCode = (await redeem({ code: 'ABCD2345' })).json();
      const res = await adopt({ locatorToken: 'b2'.repeat(32) });
      expect(res.statusCode).toBe(400);
      expect(res.json()).toEqual(unknownCode);
      expect(res.json().credential).toBeUndefined();
    });

    it("a kitchen screen's token presented by a till is refused before anything rotates", async () => {
      const paired = (await redeem({ code: GOOD_CODE })).json();
      const unknownCode = (await redeem({ code: 'ABCD2345' })).json();
      const before = rows()[0].credential_hash;

      const res = await adopt({ locatorToken: LOCATOR_TOKEN }, 'pos');

      // The same constant-shape refusal as an unknown token or code: nothing tells them apart.
      expect(res.statusCode).toBe(400);
      expect(res.json()).toEqual(unknownCode);
      expect(rows()[0].credential_hash).toBe(before);
      // The kitchen screen's own credential still works.
      expect((await asDevice(CLOUD_TERMINAL_ID, paired.credential)).statusCode).toBe(200);
    });

    it('an adopt that names no type, or an unknown one, is refused', async () => {
      await redeem({ code: GOOD_CODE });
      const before = rows()[0].credential_hash;
      for (const type of [null, 'mobile', 'KDS']) {
        const res = await adopt({ locatorToken: LOCATOR_TOKEN }, type);
        expect(res.statusCode).toBe(400);
        expect(res.json().error.code).toBe('INVALID_CODE');
      }
      expect(rows()[0].credential_hash).toBe(before);
    });

    it('a revoked terminal cannot adopt, and keeps no credential', async () => {
      await redeem({ code: GOOD_CODE });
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
      await redeem({ code: GOOD_CODE });
      const res = await adopt(token === undefined ? {} : { locatorToken: token });
      expect(res.statusCode).toBe(400);
      expect(res.json().error.code).toBe('INVALID_CODE');
    });

    it('failures share the pairing limiter, and a success gives its slot back', async () => {
      await redeem({ code: GOOD_CODE });
      expect((await adopt({ locatorToken: LOCATOR_TOKEN })).statusCode).toBe(200);
      for (let i = 0; i < 3; i++) {
        expect((await adopt({ locatorToken: 'c3'.repeat(32) })).statusCode).toBe(400);
      }
      // maxPerClient is 3: the success did not count, the three failures did.
      const blocked = await adopt({ locatorToken: LOCATOR_TOKEN });
      expect(blocked.statusCode).toBe(429);
      expect(blocked.headers['retry-after']).toBeDefined();
      // ...and the same budget now refuses a code, too.
      expect((await redeem({ code: 'ABCD2345' })).statusCode).toBe(429);
    });

    it('never logs the locator token', async () => {
      await redeem({ code: GOOD_CODE });
      logged.length = 0;
      await adopt({ locatorToken: LOCATOR_TOKEN });
      await adopt({ locatorToken: 'd4'.repeat(32) });
      expect(logged.length).toBeGreaterThan(0);
      expect(logged.join('\n')).not.toContain(LOCATOR_TOKEN);
      expect(logged.join('\n')).not.toContain('d4'.repeat(32));
    });

    it('is reachable without a device credential', async () => {
      await redeem({ code: GOOD_CODE });
      const res = await adopt({ locatorToken: LOCATOR_TOKEN });
      expect(res.statusCode).not.toBe(401);
    });
  });
});
