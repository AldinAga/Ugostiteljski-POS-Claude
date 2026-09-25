import Fastify, { type FastifyInstance } from 'fastify';
import Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { randomUUID } from 'node:crypto';
import { runMigrations } from '../../database/migrate.js';
import { LocalOrderService } from './local-order.service.js';
import { registerOrderRoutes } from './order-routes.js';
import {
  DeviceAuthService,
  registerDeviceAuth,
  generateDeviceCredential,
  sha256Hex,
} from '../../core/device-auth.js';

/**
 * Route-level tests for POST /orders/:localOrderId/items — modifiers + note (schema v12, see
 * task-4-brief.md). Same real fastify.inject() + real better-sqlite3 harness as
 * chaos-wan-partition.test.ts, scoped down to just this route since order-routes.ts has no
 * dedicated test file of its own yet.
 */

function makeLogger() {
  return {
    info: () => {},
    warn: () => {},
    error: () => {},
    debug: () => {},
  } as any;
}

function makeDb(): Database.Database {
  const db = new Database(':memory:');
  db.pragma('foreign_keys = ON');
  runMigrations(db);
  return db;
}

const DEVICE_ID = 'dev-modnote-pos-1';
const TENANT_ID = 'tenant-modnote-1';
const LOCATION_ID = 'loc-modnote-1';

describe('POST /orders/:localOrderId/items — modifiers and note (v12)', () => {
  let db: Database.Database;
  let app: FastifyInstance;
  let credential: string;
  let authHeaders: Record<string, string>;
  let orderId: string;

  beforeEach(async () => {
    db = makeDb();
    const logger = makeLogger();
    const localOrderService = new LocalOrderService(db, logger);

    credential = generateDeviceCredential();
    db.prepare(
      `INSERT INTO device (id, site_id, name, credential_hash, tenant_id, location_id, status)
       VALUES (?, 'site-modnote', 'POS 1', ?, ?, ?, 'active')`
    ).run(DEVICE_ID, sha256Hex(credential), TENANT_ID, LOCATION_ID);
    authHeaders = { 'x-device-id': DEVICE_ID, 'x-device-credential': credential };

    app = Fastify();
    registerDeviceAuth(app, new DeviceAuthService(db, logger), logger);
    registerOrderRoutes(app, localOrderService, logger);

    orderId = randomUUID();
    const createRes = await app.inject({
      method: 'POST',
      url: '/orders',
      headers: authHeaders,
      payload: { id: orderId, tenantId: TENANT_ID, locationId: LOCATION_ID },
    });
    expect(createRes.statusCode).toBe(201);
  });

  afterEach(async () => {
    await app.close();
    db.close();
  });

  it('accepts modifiers and note, and the response item carries them back', async () => {
    const res = await app.inject({
      method: 'POST',
      url: `/orders/${orderId}/items`,
      headers: authHeaders,
      payload: {
        productName: 'Kapučino',
        quantity: 2,
        unitPriceMinor: 25000,
        modifiers: [
          { modifierId: 'm-oat', name: 'Ovseno', priceDeltaMinor: 5000, quantity: 1 },
          { modifierId: 'm-m', name: 'Srednja', priceDeltaMinor: 10000, quantity: 1 },
        ],
        note: 'Bez šećera',
      },
    });

    expect(res.statusCode).toBe(201);
    const body = res.json();
    const item = body.items[0];
    expect(item.modifiers).toEqual([
      { modifierId: 'm-oat', name: 'Ovseno', priceDeltaMinor: 5000, quantity: 1 },
      { modifierId: 'm-m', name: 'Srednja', priceDeltaMinor: 10000, quantity: 1 },
    ]);
    expect(item.note).toBe('Bez šećera');
    expect(item.lineTotalMinor).toBe((25000 + 5000 + 10000) * 2);
  });

  it('rejects more than 20 modifiers with 400', async () => {
    const modifiers = Array.from({ length: 21 }, (_, i) => ({
      modifierId: `m-${i}`,
      name: `Modifier ${i}`,
      priceDeltaMinor: 100,
      quantity: 1,
    }));

    const res = await app.inject({
      method: 'POST',
      url: `/orders/${orderId}/items`,
      headers: authHeaders,
      payload: {
        productName: 'Kapučino',
        quantity: 1,
        unitPriceMinor: 25000,
        modifiers,
      },
    });

    expect(res.statusCode).toBe(400);
  });

  it('rejects a note longer than 200 characters with 400', async () => {
    const res = await app.inject({
      method: 'POST',
      url: `/orders/${orderId}/items`,
      headers: authHeaders,
      payload: {
        productName: 'Kapučino',
        quantity: 1,
        unitPriceMinor: 25000,
        note: 'x'.repeat(201),
      },
    });

    expect(res.statusCode).toBe(400);
  });
});
