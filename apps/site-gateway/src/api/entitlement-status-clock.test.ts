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

/** GET /api/entitlement/status hands the clock diagnosis on, next to the existing fields. */
const silent = { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} } as any;

describe('GET /api/entitlement/status: clock diagnosis', () => {
  let db: Database.Database;
  let app: FastifyInstance;
  let pairing: DevicePairingService;
  let licence: Record<string, unknown>;

  beforeEach(async () => {
    db = new Database(':memory:');
    runMigrations(db);
    licence = {
      state: 'VALID',
      modules: [],
      activated: true,
      lastRefreshError: null,
      clockWrong: false,
      clockSkewSeconds: null,
    };
    const hardLock = {
      getStatus: async () => ({
        licence,
        isLocked: false,
        reason: null,
        reasonCode: null,
        lastActivatedRevision: null,
        lastTrustedCentralTime: null,
      }),
    };
    const config = { SITE_ID: 's', TENANT_ID: 't', LOCATION_ID: 'l', dataDir: '.' } as Config;
    pairing = new DevicePairingService(config, db, silent);
    app = Fastify({ ajv: { customOptions: { ...GATEWAY_AJV_OPTIONS } } });
    registerApiRoutes(app, db, silent, {} as never, hardLock as never, pairing, {} as never, {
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

  it('carries clockWrong and clockSkewSeconds, and keeps the existing fields', async () => {
    licence.clockWrong = true;
    licence.clockSkewSeconds = 600;
    licence.lastRefreshError = 'Sat uređaja nije tačan.';
    const res = await app.inject({ method: 'GET', url: '/api/entitlement/status' });
    expect(res.statusCode).toBe(200);
    expect(res.json().licence).toMatchObject({
      state: 'VALID',
      activated: true,
      lastRefreshError: 'Sat uređaja nije tačan.',
      clockWrong: true,
      clockSkewSeconds: 600,
    });
  });

  it('reports no diagnosis as false and null', async () => {
    const res = await app.inject({ method: 'GET', url: '/api/entitlement/status' });
    expect(res.json().licence).toMatchObject({ clockWrong: false, clockSkewSeconds: null });
  });
});
