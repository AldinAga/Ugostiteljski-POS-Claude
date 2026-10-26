import Fastify, { type FastifyInstance } from 'fastify';
import Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { runMigrations } from '../database/migrate.js';
import {
  DeviceAuthService,
  generateDeviceCredential,
  registerDeviceAuth,
  sha256Hex,
} from './device-auth.js';
import { DEVICE_SELF_PATH, registerDeviceSelfRoute } from './device-self.js';

/**
 * `GET /api/pairing/self` answers a paired screen "which device are you, and what kind". The till
 * and the kitchen screen share the gateway origin, so an older bundle that kept one credential
 * under shared keys needs this to know whose credential it found (utils/deviceCredential.ts in
 * pos-web and kds-web). A REAL gateway (device auth + route) on an in-memory database.
 */

function pair(db: Database.Database, id: string, deviceType: 'pos' | 'kds' | null) {
  const credential = generateDeviceCredential();
  db.prepare(
    `INSERT INTO device (id, site_id, name, credential_hash, tenant_id, location_id, status, cloud_device_id, device_type)
     VALUES (?, 'site-test', ?, ?, 'tenant-a', 'loc-a', 'active', ?, ?)`
  ).run(id, id, sha256Hex(credential), `cloud-${id}`, deviceType);
  return { 'x-device-id': id, 'x-device-credential': credential };
}

describe('GET /api/pairing/self', () => {
  let app: FastifyInstance;
  let db: Database.Database;
  const logger = { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} } as any;

  beforeEach(async () => {
    db = new Database(':memory:');
    runMigrations(db);
    app = Fastify();
    registerDeviceAuth(app, new DeviceAuthService(db, logger), logger);
    registerDeviceSelfRoute(app);
    await app.ready();
  });

  afterEach(async () => {
    await app.close();
    db.close();
  });

  const self = (headers: Record<string, string>) =>
    app.inject({ method: 'GET', url: DEVICE_SELF_PATH, headers });

  it('tells a kitchen screen it is a kitchen screen', async () => {
    const res = await self(pair(db, 'kds-1', 'kds'));
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ device: { id: 'kds-1', deviceType: 'kds' } });
  });

  it('tells a till it is a till', async () => {
    const res = await self(pair(db, 'till-1', 'pos'));
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ device: { id: 'till-1', deviceType: 'pos' } });
  });

  it('says null for an older untyped pairing, never a guess', async () => {
    const res = await self(pair(db, 'old-1', null));
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ device: { id: 'old-1', deviceType: null } });
  });

  it('answers the uniform 401 to a wrong credential, and carries no credential back', async () => {
    const headers = pair(db, 'till-2', 'pos');
    const res = await self({ ...headers, 'x-device-credential': 'wrong' });
    expect(res.statusCode).toBe(401);
    expect(res.body).not.toContain(headers['x-device-credential']);
  });

  it('answers 401 with no headers at all', async () => {
    const res = await self({});
    expect(res.statusCode).toBe(401);
  });
});
