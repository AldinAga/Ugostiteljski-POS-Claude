import Database from 'better-sqlite3';
import Fastify, { type FastifyInstance } from 'fastify';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { PairingRequestStore } from '../components/pairing-requests.js';
import { runMigrations } from '../database/migrate.js';
import {
  DeviceAuthService,
  generateDeviceCredential,
  registerDeviceAuth,
  sha256Hex,
} from '../core/device-auth.js';
import { PairingAttemptLimiter } from '../core/pairing-rate-limit.js';
import { GATEWAY_AJV_OPTIONS } from '../core/gateway.js';
import { registerApiRoutes } from './routes.js';
import { LicenceStore } from '../licensing/licence-store.js';
import { LicenceManager } from '../licensing/licence-manager.js';
import { TrustedClock } from '../licensing/trusted-clock.js';
import { ModuleAccessResolver } from '../components/module-access-resolver.js';
import { HardLockManager, isBlockedReadAllowed } from '../components/hard-lock.js';
import { DevicePairingService } from '../components/device-pairing.js';
import type { Config } from '../config/index.js';

/**
 * GET /api/outbox/overview over REAL HTTP routing (fastify.inject), the real device-auth hook,
 * a real SQLite file and the real route registration.
 */

const ADMIN_TOKEN = 'operator-bootstrap-token-abc123';
const SECRET = 'PAYLOAD-SECRET-CARD-4111111111111111';
const logger = { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} } as any;

const config = {
  PORT: 3100,
  HOST: '127.0.0.1',
  SITE_ID: 'site-test',
  TENANT_ID: 'tenant-a',
  LOCATION_ID: 'loc-a',
  CLOUD_API_URL: 'http://127.0.0.1:65533',
  dataDir: '.',
  database: { filename: ':memory:', wal: false },
  corsOrigins: [],
  syncEndpointUrl: 'http://127.0.0.1:65533/sync/events',
  snapshotDir: '.',
} as unknown as Config;

describe('GET /api/outbox/overview', () => {
  let dir: string;
  let db: Database.Database;
  let app: FastifyInstance;

  async function build(adminToken: string | undefined) {
    const licence = new LicenceManager({
      store: new LicenceStore(db, '.'),
      client: null,
      rootKeySet: null,
      logger,
      version: 'test',
    });
    const hardLock = new HardLockManager(config, { licence, clock: new TrustedClock(db) }, logger);
    app = Fastify({ ajv: { customOptions: { ...GATEWAY_AJV_OPTIONS } } });
    registerDeviceAuth(app, new DeviceAuthService(db, logger), logger, { adminToken });
    registerApiRoutes(
      app,
      db,
      logger,
      licence,
      hardLock,
      new DevicePairingService(config, db, logger),
      new ModuleAccessResolver(config, licence),
      { pairingLimiter: new PairingAttemptLimiter(), pairingRequests: new PairingRequestStore(db) }
    );
    await app.ready();
  }

  function pairTill(): Record<string, string> {
    const credential = generateDeviceCredential();
    db.prepare(
      `INSERT INTO device (id, site_id, name, credential_hash, tenant_id, location_id, status)
       VALUES ('dev-pos', 'site-test', 'dev-pos', ?, 'tenant-a', 'loc-a', 'active')`
    ).run(sha256Hex(credential));
    return { 'x-device-id': 'dev-pos', 'x-device-credential': credential };
  }

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'outbox-overview-route-'));
    db = new Database(join(dir, 'gateway.db'));
    db.pragma('foreign_keys = ON');
    runMigrations(db);
    const ins = db.prepare(
      `INSERT INTO outbox (id, aggregate_type, aggregate_id, event_type, payload, last_error,
                           dead_lettered_at, retry_count)
       VALUES (?, 'order', ?, 'order.payment_recorded.offline', ?, ?, ?, ?)`
    );
    const payload = JSON.stringify({ card: SECRET });
    ins.run(
      'e1',
      'order-1',
      payload,
      'Rejected by the cloud: item_cancelled',
      '2026-12-22T08:00:00.000Z',
      1
    );
    ins.run('e2', 'order-2', payload, 'Held: licence', null, 0);
    ins.run('e3', 'order-3', payload, null, null, 0);
  });
  afterEach(async () => {
    await app?.close();
    db.close();
    rmSync(dir, { recursive: true, force: true });
  });

  it('answers the admin token with the grouped overview and no payload', async () => {
    await build(ADMIN_TOKEN);
    const res = await app.inject({
      method: 'GET',
      url: '/api/outbox/overview',
      headers: { 'x-gateway-admin-token': ADMIN_TOKEN },
    });

    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.counts).toMatchObject({ pending: 1, held: 1, retrying: 0, deadLettered: 1 });
    expect(body.byReason.map((r: { code: string }) => r.code).sort()).toEqual([
      'held_licence',
      'rejected:item_cancelled',
    ]);
    expect(res.body).not.toContain(SECRET);
    expect(res.body).not.toContain('order-1');
  });

  it.each([
    ['no credentials', {}],
    ['a wrong admin token', { 'x-gateway-admin-token': 'not-the-token' }],
  ])('refuses %s with 401', async (_n, headers) => {
    await build(ADMIN_TOKEN);
    const res = await app.inject({ method: 'GET', url: '/api/outbox/overview', headers });
    expect(res.statusCode).toBe(401);
    expect(res.body).not.toContain('counts');
  });

  it('refuses a paired till (admin-only, also through a percent-encoded path)', async () => {
    await build(ADMIN_TOKEN);
    const till = pairTill();
    for (const url of ['/api/outbox/overview', '/api/outbox/%6Fverview']) {
      const res = await app.inject({ method: 'GET', url, headers: till });
      expect(res.statusCode, url).toBe(401);
    }
  });

  it('answers 401 to everyone when the gateway has no admin token configured', async () => {
    await build(undefined);
    for (const headers of [{}, { 'x-gateway-admin-token': '' }, { 'x-gateway-admin-token': 'x' }]) {
      const res = await app.inject({ method: 'GET', url: '/api/outbox/overview', headers });
      expect(res.statusCode).toBe(401);
    }
  });

  it('is not on the blocked-lock read list: a suspended/revoked/cancelled gateway answers 423', () => {
    // Same decision as /api/outbox/status and /failed. Widening it would be an allow-list change.
    expect(isBlockedReadAllowed('/api/outbox/overview')).toBe(false);
    expect(isBlockedReadAllowed('/api/outbox/failed')).toBe(false);
    expect(isBlockedReadAllowed('/api/outbox/status')).toBe(false);
  });
});
