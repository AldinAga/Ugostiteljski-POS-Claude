import Database from 'better-sqlite3';
import Fastify, { type FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { PairingRequestStore } from '../components/pairing-requests.js';
import { DevicePairingService } from '../components/device-pairing.js';
import type { Config } from '../config/index.js';
import { GATEWAY_AJV_OPTIONS } from '../core/gateway.js';
import { PairingAttemptLimiter } from '../core/pairing-rate-limit.js';
import { runMigrations } from '../database/migrate.js';
import { registerApiRoutes } from './routes.js';

/**
 * hard_lock_locked_at is the gateway's own record of when the lock began. PUT /api/config/:key
 * is open while the gateway is NOT locked, so without a guard anyone with API access could plant
 * that row first and have it adopted as the lock time later.
 */
const silent = { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} } as any;

describe('PUT /api/config/:key and the hard lock time', () => {
  let db: Database.Database;
  let app: FastifyInstance;
  let pairing: DevicePairingService;

  beforeEach(async () => {
    db = new Database(':memory:');
    runMigrations(db);
    const config = { SITE_ID: 's', TENANT_ID: 't', LOCATION_ID: 'l', dataDir: '.' } as Config;
    pairing = new DevicePairingService(config, db, silent);
    app = Fastify({ ajv: { customOptions: { ...GATEWAY_AJV_OPTIONS } } });
    registerApiRoutes(app, db, silent, {} as never, {} as never, pairing, {} as never, {
      pairingRequests: new PairingRequestStore(db),
      pairingLimiter: new PairingAttemptLimiter({ maxPerClient: 3 }),
      isCloudLinked: () => true,
    });
    await app.ready();
  });

  afterEach(async () => {
    pairing.stop();
    await app.close();
    db.close();
  });

  const lockedAtRow = () =>
    db.prepare(`SELECT value FROM local_config WHERE key = 'hard_lock_locked_at'`).get();

  it.each(['hard_lock_last_unlocked_at', 'hard%5Flock%5Flast%5Funlocked%5Fat'])(
    'refuses to write %s too: it is the other half of the lock time',
    async (key) => {
      const res = await app.inject({
        method: 'PUT',
        url: `/api/config/${key}`,
        payload: { value: '2099-01-01T00:00:00.000Z' },
      });
      expect(res.statusCode).toBe(403);
      expect(
        db.prepare(`SELECT value FROM local_config WHERE key = 'hard_lock_last_unlocked_at'`).get()
      ).toBeUndefined();
    }
  );

  it('refuses to write hard_lock_locked_at and stores nothing', async () => {
    const res = await app.inject({
      method: 'PUT',
      url: '/api/config/hard_lock_locked_at',
      payload: { value: '2020-01-01T00:00:00.000Z' },
    });
    expect(res.statusCode).toBe(403);
    expect(lockedAtRow()).toBeUndefined();
  });

  // Fastify decodes the path parameter, so an escaped spelling is the same key.
  it.each([
    '/api/config/hard%5Flock%5Flocked%5Fat',
    '/api/config/hard_lock%5Flocked_at',
    '/api/config/%68ard_lock_locked_at',
  ])('the escaped spelling %s is refused too', async (url) => {
    const res = await app.inject({
      method: 'PUT',
      url,
      payload: { value: '2020-01-01T00:00:00Z' },
    });
    expect(res.statusCode).toBe(403);
    expect(lockedAtRow()).toBeUndefined();
  });

  it('another case is a different key and never becomes the lock time', async () => {
    const res = await app.inject({
      method: 'PUT',
      url: '/api/config/HARD_LOCK_LOCKED_AT',
      payload: { value: '2020-01-01T00:00:00Z' },
    });
    expect(res.statusCode).toBe(200);
    expect(lockedAtRow()).toBeUndefined();
  });

  // The revocation-verdict counter is the licence manager's own record; wiping it through the
  // open API would reset the "three answers" streak.
  it('refuses to write licence_revocation_verdicts and leaves the stored counter alone', async () => {
    const stored = '{"count":2,"first":"2026-01-01T00:00:00.000Z"}';
    db.prepare(`INSERT INTO local_config (key, value) VALUES (?, ?)`).run(
      'licence_revocation_verdicts',
      stored
    );
    const res = await app.inject({
      method: 'PUT',
      url: '/api/config/licence_revocation_verdicts',
      payload: { value: null },
    });
    expect(res.statusCode).toBe(403);
    expect(
      db.prepare(`SELECT value FROM local_config WHERE key = 'licence_revocation_verdicts'`).get()
    ).toEqual({ value: stored });
  });

  it('negative control: any other key is still written', async () => {
    const res = await app.inject({
      method: 'PUT',
      url: '/api/config/pos_theme',
      payload: { value: 'dark' },
    });
    expect(res.statusCode).toBe(200);
    expect(
      db.prepare(`SELECT value FROM local_config WHERE key = 'pos_theme'`).get()
    ).toBeDefined();
  });
});
