import Fastify, { type FastifyInstance } from 'fastify';
import Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { runMigrations } from '../database/migrate.js';
import { DeviceAuthService, registerDeviceAuth } from '../core/device-auth.js';
import { PairingAttemptLimiter } from '../core/pairing-rate-limit.js';
import { PairingRequestStore, type ApprovedOutcome } from '../components/pairing-requests.js';
import { registerApiRoutes } from './routes.js';
import { DevicePairingService } from '../components/device-pairing.js';
import type { Config } from '../config/index.js';
import { GATEWAY_AJV_OPTIONS } from '../core/gateway.js';

/**
 * The two routes a not-yet-approved till or kitchen screen talks to: one to ask, one to poll.
 * Both are reached with no device credential (the device has none yet), behind the real
 * default-deny device-auth hook, so an accidental loss of the exemption fails here.
 */

const LAN_IP = '192.168.1.20';

/** Everything logged, serialised, so a test can prove a secret never reached the log. */
const logged: string[] = [];
const record =
  () =>
  (...args: unknown[]) => {
    logged.push(JSON.stringify(args));
  };
const logger = { info: record(), warn: record(), error: record(), debug: record() } as any;

const OUTCOME: ApprovedOutcome = {
  device: {
    id: 'term-1',
    siteId: 'site-test',
    name: 'Kasa 2',
    tenantId: 'tenant-a',
    locationId: 'loc-a',
    status: 'active',
    createdAt: '2026-10-28T10:00:00.000Z',
    updatedAt: '2026-10-28T10:00:00.000Z',
  },
  credential: 'c'.repeat(64),
  deviceType: 'pos',
  kitchenStationId: null,
  locatorToken: 'd'.repeat(64),
};

describe('pairing request routes', () => {
  let db: Database.Database;
  let app: FastifyInstance;
  let store: PairingRequestStore;
  let limiter: PairingAttemptLimiter;
  let linked: boolean;
  let pairing: DevicePairingService;

  beforeEach(async () => {
    logged.length = 0;
    linked = true;
    db = new Database(':memory:');
    runMigrations(db);
    store = new PairingRequestStore(db);
    limiter = new PairingAttemptLimiter({ maxPerClient: 3 });
    app = Fastify({ ajv: { customOptions: { ...GATEWAY_AJV_OPTIONS } } });
    registerDeviceAuth(app, new DeviceAuthService(db, logger), logger, {});
    pairing = new DevicePairingService(
      { SITE_ID: 'site-test', TENANT_ID: 'tenant-a', dataDir: '.' } as unknown as Config,
      db,
      logger
    );
    registerApiRoutes(app, db, logger, {} as never, {} as never, pairing, {} as never, {
      pairingLimiter: limiter,
      pairingRequests: store,
      isCloudLinked: () => linked,
    });
    await app.ready();
  });

  afterEach(async () => {
    await app.close();
    db.close();
  });

  const ask = (remoteAddress: string, payload: unknown = { deviceType: 'pos' }) =>
    app.inject({
      method: 'POST',
      url: '/api/pairing/requests',
      remoteAddress,
      payload: payload as never,
    });
  const poll = (id: string, secret?: string) =>
    app.inject({
      method: 'GET',
      url: `/api/pairing/requests/${id}`,
      remoteAddress: LAN_IP,
      headers: secret === undefined ? {} : { 'x-pairing-secret': secret },
    });

  it('creates a request from a private LAN address with no device credential', async () => {
    const res = await ask(LAN_IP);
    expect(res.statusCode).toBe(201);
    const body = res.json();
    expect(body.requestId).toEqual(expect.any(String));
    expect(body.secret).toMatch(/^[0-9a-f]{64}$/);
    expect(body.verificationCode).toMatch(/^[0-9]{6}$/);
    expect(body.suggestedName).toBe('Kasa 1');
    expect(body.expiresAt).toEqual(expect.any(String));
  });

  it.each([
    '10.0.0.7',
    '172.16.4.1',
    '172.31.255.1',
    '127.0.0.1',
    '::1',
    'fd12::1',
    '::ffff:192.168.0.9',
  ])('accepts the private address %s', async (ip) => {
    expect((await ask(ip)).statusCode).toBe(201);
  });

  it.each(['203.0.113.5', '172.32.0.1', '8.8.8.8', '2001:db8::1', '::ffff:203.0.113.5'])(
    'refuses the public address %s with 403 PAIRING_LAN_ONLY and stores nothing',
    async (ip) => {
      const res = await ask(ip);
      expect(res.statusCode).toBe(403);
      expect(res.json().error.code).toBe('PAIRING_LAN_ONLY');
      expect(res.json().error.message).toBe(
        'Novi uređaj može da zatraži odobrenje samo iz lokalne mreže lokala.'
      );
      expect(db.prepare('SELECT COUNT(*) AS c FROM pairing_request').get()).toEqual({ c: 0 });
    }
  );

  it('answers 503 GATEWAY_NOT_LINKED when the gateway has no cloud link', async () => {
    linked = false;
    const res = await ask(LAN_IP);
    expect(res.statusCode).toBe(503);
    expect(res.json().error.code).toBe('GATEWAY_NOT_LINKED');
    expect(res.json().error.message).toBe(
      'Gateway još nije povezan sa oblakom, pa vlasnik ne može da odobri ovaj uređaj. Prvo povežite gateway.'
    );
    expect(db.prepare('SELECT COUNT(*) AS c FROM pairing_request').get()).toEqual({ c: 0 });
  });

  it('answers 429 TOO_MANY_PENDING with the Serbian message when 5 already wait', async () => {
    for (let i = 0; i < 5; i++) store.create({ deviceType: 'kds', clientIp: LAN_IP });
    const res = await ask(LAN_IP);
    expect(res.statusCode).toBe(429);
    expect(res.json().error).toEqual({
      code: 'TOO_MANY_PENDING',
      message:
        'Već 5 uređaja čeka odobrenje. Odobrite ili odbijte neki u Upravljanju lokalom → Povezivanje restorana, pa pokušajte ponovo.',
    });
  });

  it('counts every created request against the pairing limiter', async () => {
    for (let i = 0; i < 3; i++) expect((await ask(LAN_IP)).statusCode).toBe(201);
    const res = await ask(LAN_IP);
    expect(res.statusCode).toBe(429);
    expect(res.json().error.code).toBe('TOO_MANY_ATTEMPTS');
  });

  it('rejects an unknown device type before anything is stored', async () => {
    expect((await ask(LAN_IP, { deviceType: 'mobile' })).statusCode).toBe(400);
    expect(db.prepare('SELECT COUNT(*) AS c FROM pairing_request').get()).toEqual({ c: 0 });
  });

  it('polls a pending request with its secret', async () => {
    const created = (await ask(LAN_IP)).json();
    const res = await poll(created.requestId, created.secret);
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({
      status: 'pending',
      verificationCode: created.verificationCode,
      expiresAt: created.expiresAt,
    });
  });

  it('answers a missing secret, a wrong secret and an unknown id with the same 404', async () => {
    const created = (await ask(LAN_IP)).json();
    const missing = await poll(created.requestId);
    const wrong = await poll(created.requestId, 'f'.repeat(64));
    const unknown = await poll('no-such-request', created.secret);
    for (const res of [missing, wrong, unknown]) {
      expect(res.statusCode).toBe(404);
      expect(res.json().error.code).toBe('PAIRING_REQUEST_NOT_FOUND');
    }
    expect(wrong.body).toBe(missing.body);
    expect(unknown.body).toBe(missing.body);
  });

  it('hands out the approved credential once, then answers collected without it', async () => {
    const created = (await ask(LAN_IP)).json();
    expect(store.markApproved(created.requestId, 'term-1')).toBe(true);
    store.attachOutcome(created.requestId, OUTCOME);

    const first = await poll(created.requestId, created.secret);
    expect(first.statusCode).toBe(200);
    expect(first.json()).toEqual({ status: 'approved', ...OUTCOME });

    const second = await poll(created.requestId, created.secret);
    expect(second.statusCode).toBe(200);
    expect(second.json().status).toBe('collected');
    expect(second.json()).not.toHaveProperty('credential');
    expect(second.body).not.toContain(OUTCOME.credential);
  });

  it('answers approved_lost when the outcome is gone: revokes the orphan row, owes the cloud a lost report, logs once', async () => {
    const created = (await ask(LAN_IP)).json();
    // What a restart leaves behind: the terminal row stored, the request approved, no outcome.
    const termId = '77777777-7777-4777-8777-777777777777';
    pairing.mintLocalTerminal({ deviceId: termId, deviceType: 'pos', name: 'Kasa 2' });
    store.markApproved(created.requestId, termId);
    const status = () =>
      db.prepare('SELECT status, credential_hash FROM device WHERE id = ?').get(termId) as any;
    expect(status().status).toBe('active');

    const res = await poll(created.requestId, created.secret);
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ status: 'approved_lost' });
    expect(status()).toEqual({ status: 'revoked', credential_hash: null });
    expect(store.listUnappliedOwed()).toEqual([
      { localRequestId: created.requestId, reason: 'lost' },
    ]);

    // Polling again answers the same and owes nothing new, logs nothing new.
    const lines = logged.filter((l) => l.includes(termId)).length;
    expect(lines).toBeGreaterThan(0);
    expect((await poll(created.requestId, created.secret)).json()).toEqual({
      status: 'approved_lost',
    });
    expect(store.listUnappliedOwed()).toHaveLength(1);
    expect(logged.filter((l) => l.includes('lost its credential')).length).toBe(1);
  });

  it('reports rejected and expired requests to their holder', async () => {
    const a = (await ask(LAN_IP)).json();
    store.markRejected(a.requestId);
    expect((await poll(a.requestId, a.secret)).json().status).toBe('rejected');

    db.prepare(
      `UPDATE pairing_request SET expires_at = '2000-01-01T00:00:00.000Z' WHERE id != ?`
    ).run(a.requestId);
    const b = (await ask('192.168.1.21')).json();
    db.prepare(
      `UPDATE pairing_request SET expires_at = '2000-01-01T00:00:00.000Z' WHERE id = ?`
    ).run(b.requestId);
    expect((await poll(b.requestId, b.secret)).json().status).toBe('expired');
  });

  it('never logs a request secret, a credential or a locator token', async () => {
    const created = (await ask(LAN_IP)).json();
    await poll(created.requestId, created.secret);
    await poll(created.requestId, 'f'.repeat(64));
    store.markApproved(created.requestId, 'term-1');
    store.attachOutcome(created.requestId, OUTCOME);
    await poll(created.requestId, created.secret);
    await poll(created.requestId, created.secret);
    expect(logged.length).toBeGreaterThan(0);
    for (const line of logged) {
      expect(line).not.toContain(created.secret);
      expect(line).not.toContain(OUTCOME.credential);
      expect(line).not.toContain(OUTCOME.locatorToken);
    }
  });
});
