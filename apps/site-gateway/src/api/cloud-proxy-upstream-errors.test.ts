import Fastify, { type FastifyInstance } from 'fastify';
import Database from 'better-sqlite3';
import http from 'node:http';
import net from 'node:net';
import type { AddressInfo } from 'node:net';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { runMigrations } from '../database/migrate.js';
import {
  DeviceAuthService,
  generateDeviceCredential,
  registerDeviceAuth,
  sha256Hex,
} from '../core/device-auth.js';
import { registerCloudProxy } from './cloud-proxy.js';

/**
 * A till's PIN login (and every other forwarded call) while the cloud cannot be reached. The till
 * decides "work without the internet" from the status class (502, 503 and 504 are a gateway that
 * cannot reach the cloud); a 500 reads as "the cloud broke", so the cashier is told the PIN failed
 * and the offline mode never starts. @fastify/reply-from answers 500 for a refused connection, a
 * reset socket and an unreachable network, so the proxy maps every transport failure itself.
 */

const logger = { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} } as any;

describe('forwarded call while the cloud cannot be reached', () => {
  let db: Database.Database;
  let app: FastifyInstance | undefined;
  let closers: Array<() => Promise<void>>;
  let till: Record<string, string>;
  let gatewayOrigin: string;

  async function boot(cloudApiUrl: string) {
    db = new Database(':memory:');
    db.pragma('foreign_keys = ON');
    runMigrations(db);
    const credential = generateDeviceCredential();
    db.prepare(
      `INSERT INTO device (id, site_id, name, credential_hash, tenant_id, location_id, status, cloud_device_id, device_type)
       VALUES ('pos-1', 'site', 'pos-1', ?, 'tenant-a', 'loc-a', 'active', 'cloud-pos-1', 'pos')`
    ).run(sha256Hex(credential));
    till = { 'x-device-id': 'pos-1', 'x-device-credential': credential };
    app = Fastify();
    registerDeviceAuth(app, new DeviceAuthService(db, logger), logger, {});
    await registerCloudProxy(app, {
      cloudApiUrl,
      deviceId: 'gateway-1',
      deviceCredential: 'gateway-secret',
    });
    await app.listen({ host: '127.0.0.1', port: 0 });
    gatewayOrigin = `http://127.0.0.1:${(app.server.address() as AddressInfo).port}`;
  }

  // A real HTTP round trip, as the till makes it: `inject` hands the proxy a fake request stream
  // whose failure rejects the call itself, which is not what a browser sees.
  const verifyPin = async () => {
    const res = await fetch(`${gatewayOrigin}/api/backend/employees/verify-pin`, {
      method: 'POST',
      headers: { origin: gatewayOrigin, 'content-type': 'application/json', ...till },
      body: JSON.stringify({ pin: '1234' }),
    });
    const body = await res.text();
    return { statusCode: res.status, body, json: () => JSON.parse(body) };
  };

  beforeEach(() => {
    closers = [];
  });

  afterEach(async () => {
    await app?.close();
    for (const close of closers) await close();
    db.close();
  });

  /** An address nothing listens on: the connection is refused. */
  async function refusedUrl(): Promise<string> {
    const probe = net.createServer();
    await new Promise<void>((r) => probe.listen(0, '127.0.0.1', r));
    const { port } = probe.address() as AddressInfo;
    await new Promise<void>((r) => probe.close(() => r()));
    return `http://127.0.0.1:${port}`;
  }

  it('connection refused (no internet, cloud host not listening): 503, never 500', async () => {
    await boot(await refusedUrl());
    const res = await verifyPin();
    expect(res.statusCode).toBe(503);
    expect(res.json()).toMatchObject({ error: { code: 'CLOUD_UNREACHABLE' } });
  });

  it('socket reset mid-request: 502, never 500', async () => {
    const server = http.createServer((req) => {
      req.resume();
      req.on('end', () => req.socket.destroy());
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    closers.push(async () => {
      server.closeAllConnections();
      await new Promise<void>((r) => server.close(() => r()));
    });
    await boot(`http://127.0.0.1:${(server.address() as AddressInfo).port}`);
    const res = await verifyPin();
    expect(res.statusCode).toBe(502);
    expect(res.json()).toMatchObject({ error: { code: 'CLOUD_UNREACHABLE' } });
  });

  it('the error body never carries the cloud address or the internal error text', async () => {
    const url = await refusedUrl();
    await boot(url);
    const res = await verifyPin();
    expect(res.body).not.toContain(url);
    expect(res.body).not.toMatch(/ECONNREFUSED|127\.0\.0\.1/);
  });

  it('a real answer from the cloud, even a 500 of its own, still passes through unchanged', async () => {
    const server = http.createServer((req, res) => {
      req.resume();
      req.on('end', () => {
        res.statusCode = 500;
        res.setHeader('content-type', 'application/json');
        res.end('{"statusCode":500,"message":"cloud bug"}');
      });
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    closers.push(async () => {
      server.closeAllConnections();
      await new Promise<void>((r) => server.close(() => r()));
    });
    await boot(`http://127.0.0.1:${(server.address() as AddressInfo).port}`);
    const res = await verifyPin();
    expect(res.statusCode).toBe(500);
    expect(res.json()).toEqual({ statusCode: 500, message: 'cloud bug' });
  });
});
