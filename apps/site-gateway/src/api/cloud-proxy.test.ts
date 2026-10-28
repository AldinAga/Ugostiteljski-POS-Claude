import Fastify, { type FastifyInstance } from 'fastify';
import helmet from '@fastify/helmet';
import Database from 'better-sqlite3';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { WebSocket, WebSocketServer } from 'ws';
import { runMigrations } from '../database/migrate.js';
import {
  DeviceAuthService,
  generateDeviceCredential,
  registerDeviceAuth,
  sha256Hex,
} from '../core/device-auth.js';
import { registerCloudProxy } from './cloud-proxy.js';

/**
 * The gateway is the only thing a till or kitchen screen talks to; the cloud trusts it as
 * "gateway + terminal". These tests run a REAL proxy in front of a REAL (fake) upstream that
 * records exactly what reached it, so a header that leaks is seen where it matters: on the
 * cloud's side of the wire.
 */

const GATEWAY_ID = 'gateway-1';
const GATEWAY_CREDENTIAL = 'gateway-secret-credential';
const LAN_HOST = '192.168.1.50:3100';
const OWN_ORIGIN = `http://${LAN_HOST}`;

interface Seen {
  method: string;
  url: string;
  headers: http.IncomingHttpHeaders;
}

interface Upstream {
  url: string;
  seen: Seen[];
  wsSeen: Seen[];
  close: () => Promise<void>;
}

async function startUpstream(): Promise<Upstream> {
  const seen: Seen[] = [];
  const wsSeen: Seen[] = [];
  const server = http.createServer((req, res) => {
    seen.push({ method: req.method ?? '', url: req.url ?? '', headers: req.headers });
    res.setHeader('content-type', 'application/json');
    res.setHeader('set-cookie', [
      'pos_access_token=abc; Path=/; HttpOnly; Secure; SameSite=Lax; Domain=example.com',
      'kds_access_token=def; Path=/; HttpOnly; secure; SameSite=Lax',
    ]);
    res.end(JSON.stringify({ ok: true }));
  });
  const wss = new WebSocketServer({ noServer: true });
  server.on('upgrade', (req, socket, head) => {
    wsSeen.push({ method: req.method ?? '', url: req.url ?? '', headers: req.headers });
    wss.handleUpgrade(req, socket, head, (ws) => ws.send('hello-from-cloud'));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as AddressInfo).port;
  return {
    url: `http://127.0.0.1:${port}`,
    seen,
    wsSeen,
    close: async () => {
      wss.close();
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

/**
 * The cloud knows a terminal by ITS id, not by the gateway-local one, so the two differ here on
 * purpose: a proxy that forwarded the local id would pass a test where they were equal.
 */
function pairTerminal(
  db: Database.Database,
  id: string,
  cloudDeviceId: string | null = `cloud-${id}`
) {
  const credential = generateDeviceCredential();
  db.prepare(
    `INSERT INTO device (id, site_id, name, credential_hash, tenant_id, location_id, status, cloud_device_id)
     VALUES (?, 'site-test', ?, ?, 'tenant-a', 'loc-a', 'active', ?)`
  ).run(id, id, sha256Hex(credential), cloudDeviceId);
  return { 'x-device-id': id, 'x-device-credential': credential };
}

describe('cloud proxy', () => {
  let upstream: Upstream;
  let app: FastifyInstance;
  let db: Database.Database;
  let till: Record<string, string>;
  // What the gateway knows about linking offline-added terminals (main.ts supplies the real ones).
  let linkPossible = true;
  let linkMisses = 0;
  let linkRevoked = false;
  const logger = { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} } as any;

  beforeEach(async () => {
    linkPossible = true;
    linkMisses = 0;
    linkRevoked = false;
    upstream = await startUpstream();
    db = new Database(':memory:');
    runMigrations(db);
    till = pairTerminal(db, 'till-1');
    app = Fastify();
    registerDeviceAuth(app, new DeviceAuthService(db, logger), logger, {});
    await app.register(helmet, { global: true });
    await registerCloudProxy(app, {
      cloudApiUrl: upstream.url,
      deviceId: GATEWAY_ID,
      deviceCredential: GATEWAY_CREDENTIAL,
      offlineLinkPossible: () => linkPossible,
      offlineLinkMisses: () => linkMisses,
      linkRevoked: () => linkRevoked,
    });
    await app.ready();
  });

  afterEach(async () => {
    await app.close();
    await upstream.close();
    db.close();
  });

  const call = (
    method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE',
    headers: Record<string, string> = {},
    url = '/api/backend/orders?x=1'
  ) =>
    app.inject({
      method,
      url,
      headers: { host: LAN_HOST, ...till, ...headers },
      ...(method === 'GET' ? {} : { payload: { a: 1 } }),
    });

  it('maps /api/backend/* onto the cloud /api/v1/* and keeps the query', async () => {
    const res = await call('GET');
    expect(res.statusCode).toBe(200);
    expect(upstream.seen[0]?.url).toBe('/api/v1/orders?x=1');
  });

  it('forwards the gateway credential and the authenticated terminal id, never the client one', async () => {
    const res = await call('GET', {
      'x-terminal-id': 'evil',
      'x-tenant-id': 'tenant-evil',
      'x-gateway-admin-token': 'secret',
    });
    expect(res.statusCode).toBe(200);
    const h = upstream.seen[0]!.headers;
    expect(h['x-device-id']).toBe(GATEWAY_ID);
    expect(h['x-device-credential']).toBe(GATEWAY_CREDENTIAL);
    expect(h['x-terminal-id']).toBe('cloud-till-1');
    expect(h['x-tenant-id']).toBeUndefined();
    expect(h['x-gateway-admin-token']).toBeUndefined();
  });

  it('forwards the cloud device id, not the local one, as x-terminal-id', async () => {
    const res = await call('GET');
    expect(res.statusCode).toBe(200);
    const h = upstream.seen[0]!.headers;
    expect(h['x-terminal-id']).toBe('cloud-till-1');
    expect(h['x-terminal-id']).not.toBe('till-1');
  });

  it('refuses honestly, and reaches no upstream, for a terminal that has no cloud device id', async () => {
    const local = pairTerminal(db, 'dev-local-only', null);
    const res = await app.inject({
      method: 'GET',
      url: '/api/backend/orders',
      headers: { host: LAN_HOST, ...local },
    });
    expect(res.statusCode).toBe(503);
    expect(res.json().error.code).toBe('TERMINAL_NOT_LINKED');
    expect(res.json().error.message).toContain('nije povezan');
    expect(upstream.seen).toHaveLength(0);
  });

  it('while the gateway is unlinked from the location, answers every call itself and forwards nothing', async () => {
    linkRevoked = true;
    for (const method of ['GET', 'POST'] as const) {
      const res = await call(method);
      expect(res.statusCode).toBe(503);
      expect(res.json()).toEqual({
        error: {
          code: 'TERMINAL_NOT_LINKED',
          message:
            'Ovaj gateway je odvezan od lokala. Povežite gateway, pa na uređaju zatražite odobrenje ponovo.',
        },
      });
    }
    // The dead credential never leaves the gateway.
    expect(upstream.seen).toHaveLength(0);
    linkRevoked = false;
    expect((await call('GET')).statusCode).toBe(200);
  });

  /** An offline-added row as mintLocalTerminal stores it: UUID id, typed, local, no cloud id. */
  function addOffline(type: string | null, id = '44444444-4444-4444-8444-444444444444') {
    const credential = generateDeviceCredential();
    db.prepare(
      `INSERT INTO device (id, site_id, name, credential_hash, tenant_id, location_id, status,
                           device_type, origin)
       VALUES (?, 'site-test', 'Kasa 2', ?, 'tenant-a', 'loc-a', 'active', ?, 'local')`
    ).run(id, sha256Hex(credential), type);
    return { host: LAN_HOST, 'x-device-id': id, 'x-device-credential': credential };
  }
  const getOrders = (headers: Record<string, string>) =>
    app.inject({ method: 'GET', url: '/api/backend/orders', headers });

  it('still pending: a typed offline row waits while a heartbeat worker can link it', async () => {
    const res = await getOrders(addOffline('pos'));
    expect(res.statusCode).toBe(503);
    expect(res.json().error.code).toBe('TERMINAL_PENDING');
    expect(res.json().error.message).toBe('Uređaj se još povezuje sa oblakom. Sačekajte malo.');
    expect(upstream.seen).toHaveLength(0);
    // A kitchen screen waits the same way.
    expect(
      (await getOrders(addOffline('kds', '55555555-5555-4555-8555-555555555555'))).json().error.code
    ).toBe('TERMINAL_PENDING');
    // Two beats that did not list it are not yet a refusal.
    linkMisses = 2;
    expect(
      (await getOrders(addOffline('pos', '66666666-6666-4666-8666-666666666666'))).json().error.code
    ).toBe('TERMINAL_PENDING');
  });

  it('no heartbeat worker: the link can never come, so it is not promised', async () => {
    linkPossible = false;
    const res = await getOrders(addOffline('pos'));
    expect(res.statusCode).toBe(503);
    expect(res.json().error.code).toBe('TERMINAL_NOT_LINKED');
    expect(res.json().error.message).toContain('gateway nije povezan sa oblakom');
    expect(upstream.seen).toHaveLength(0);
  });

  it('revoked gateway link: same refusal as no worker', async () => {
    // main.ts reports link_state revoked as not possible; the proxy only sees that answer.
    linkPossible = false;
    const res = await getOrders(addOffline('kds'));
    expect(res.json().error.code).toBe('TERMINAL_NOT_LINKED');
  });

  it('a mobile or untyped offline row is never pending', async () => {
    const mobile = await getOrders(addOffline('mobile'));
    expect(mobile.json().error.code).toBe('TERMINAL_NOT_LINKED');
    const untyped = await getOrders(addOffline(null, '77777777-7777-4777-8777-777777777777'));
    expect(untyped.json().error.code).toBe('TERMINAL_NOT_LINKED');
    expect(upstream.seen).toHaveLength(0);
  });

  it('refused by the cloud after 3 beats that did not list it: an honest rejection', async () => {
    linkMisses = 3;
    const res = await getOrders(addOffline('pos'));
    expect(res.statusCode).toBe(503);
    expect(res.json().error.code).toBe('TERMINAL_NOT_LINKED');
    expect(res.json().error.message).toBe(
      'Oblak nije prihvatio ovaj uređaj. Zatražite odobrenje ponovo i odobrite ga u Upravljanju lokalom → Povezivanje restorana.'
    );
    expect(upstream.seen).toHaveLength(0);
  });

  it('keeps TERMINAL_NOT_LINKED for a legacy dev- row', async () => {
    const credential = generateDeviceCredential();
    db.prepare(
      `INSERT INTO device (id, site_id, name, credential_hash, tenant_id, location_id, status,
                           device_type, origin)
       VALUES ('dev-0123456789abcdef', 'site-test', 'Stara', ?, 'tenant-a', 'loc-a', 'active', 'pos', 'local')`
    ).run(sha256Hex(credential));
    const res = await getOrders({
      host: LAN_HOST,
      'x-device-id': 'dev-0123456789abcdef',
      'x-device-credential': credential,
    });
    expect(res.json().error.code).toBe('TERMINAL_NOT_LINKED');
    expect(upstream.seen).toHaveLength(0);
  });

  it('never lets a client-supplied x-proxy-identity or x-client-cookie-capable reach the cloud', async () => {
    await call('GET', { 'x-proxy-identity': 'pos-web-secret', 'x-client-cookie-capable': '1' });
    const h = upstream.seen[0]!.headers;
    expect(h['x-proxy-identity']).toBeUndefined();
    expect(h['x-client-cookie-capable']).toBeUndefined();
  });

  it('answers 401 and reaches no upstream without a terminal credential', async () => {
    const res = await app.inject({
      method: 'GET',
      url: '/api/backend/orders',
      headers: { host: LAN_HOST },
    });
    expect(res.statusCode).toBe(401);
    expect(upstream.seen).toHaveLength(0);
  });

  it('answers the same 401 for a wrong credential', async () => {
    const res = await call('GET', { 'x-device-credential': 'wrong' });
    expect(res.statusCode).toBe(401);
    expect(upstream.seen).toHaveLength(0);
  });

  it('fails closed when it is reached without an authenticated terminal', async () => {
    // No device-auth hook at all: the proxy must not forward as the bare gateway.
    const bare = Fastify();
    await registerCloudProxy(bare, {
      cloudApiUrl: upstream.url,
      deviceId: GATEWAY_ID,
      deviceCredential: GATEWAY_CREDENTIAL,
    });
    const res = await bare.inject({
      method: 'GET',
      url: '/api/backend/orders',
      headers: { host: LAN_HOST },
    });
    expect(res.statusCode).toBe(401);
    expect(upstream.seen).toHaveLength(0);
    await bare.close();
  });

  it('refuses a foreign Origin with 403 and does not forward', async () => {
    const res = await call('GET', { origin: 'http://evil.example' });
    expect(res.statusCode).toBe(403);
    expect(res.json().error.code).toBe('ORIGIN_NOT_ALLOWED');
    expect(upstream.seen).toHaveLength(0);
  });

  it.each(['POST', 'PUT', 'PATCH', 'DELETE'] as const)(
    'refuses a cross-origin %s',
    async (method) => {
      const res = await call(method, { origin: 'http://evil.example' });
      expect(res.statusCode).toBe(403);
      expect(upstream.seen).toHaveLength(0);
    }
  );

  it.each(['POST', 'PUT', 'PATCH', 'DELETE'] as const)(
    'refuses a %s that carries no Origin at all',
    async (method) => {
      const res = await call(method);
      expect(res.statusCode).toBe(403);
      expect(res.json().error.code).toBe('ORIGIN_NOT_ALLOWED');
      expect(upstream.seen).toHaveLength(0);
    }
  );

  it.each(['POST', 'PUT', 'PATCH', 'DELETE'] as const)(
    'lets a same-origin %s through',
    async (method) => {
      const res = await call(method, { origin: OWN_ORIGIN });
      expect(res.statusCode).toBe(200);
      expect(upstream.seen).toHaveLength(1);
      expect(upstream.seen[0]!.method).toBe(method);
    }
  );

  it('does not accept an Origin that merely starts like the gateway origin', async () => {
    const res = await call('POST', { origin: `${OWN_ORIGIN}.evil.example` });
    expect(res.statusCode).toBe(403);
  });

  it('refuses a request whose Host is a DNS name (rebinding), even when Origin matches it', async () => {
    const res = await call('POST', {
      host: 'evil.example.com:3100',
      origin: 'http://evil.example.com:3100',
    });
    expect(res.statusCode).toBe(403);
    expect(upstream.seen).toHaveLength(0);
  });

  it.each([
    'pos.restoran.local:3100',
    'kasa.home.arpa:3100',
    'kasa.lan:3100',
    'kasa.internal:3100',
  ])('accepts the LAN name %s as the gateway own origin', async (host) => {
    const res = await call('POST', { host, origin: 'http://' + host });
    expect(res.statusCode).toBe(200);
  });

  it('accepts a DNS name only when the operator listed it in GATEWAY_HOSTNAMES', async () => {
    const host = 'kasa.restoran.rs:3100';
    expect((await call('POST', { host, origin: 'http://' + host })).statusCode).toBe(403);
    const listed = Fastify();
    registerDeviceAuth(listed, new DeviceAuthService(db, logger), logger, {});
    await registerCloudProxy(listed, {
      cloudApiUrl: upstream.url,
      deviceId: GATEWAY_ID,
      deviceCredential: GATEWAY_CREDENTIAL,
      allowedHostnames: ['Kasa.Restoran.rs'],
    });
    const res = await listed.inject({
      method: 'POST',
      url: '/api/backend/orders',
      headers: { ...till, host, origin: 'http://' + host },
      payload: { a: 1 },
    });
    expect(res.statusCode).toBe(200);
    await listed.close();
  });

  it('answers 401, not 403, to an unauthenticated cross-origin unsafe request (device auth runs first)', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/api/backend/orders',
      headers: { host: LAN_HOST, origin: 'http://evil.example' },
      payload: {},
    });
    expect(res.statusCode).toBe(401);
  });

  it('rewrites Set-Cookie so a browser on plain http keeps it', async () => {
    const res = await call('GET');
    const cookies = ([] as string[]).concat(res.headers['set-cookie'] ?? []);
    expect(cookies).toHaveLength(2);
    for (const c of cookies) {
      expect(c).not.toMatch(/;\s*secure/i);
      expect(c).not.toMatch(/;\s*domain=/i);
    }
    expect(cookies[0]).toContain('pos_access_token=abc');
    expect(cookies[0]).toContain('HttpOnly');
    expect(cookies[1]).toContain('kds_access_token=def');
  });

  // The /ws/kds socket (ticket-only) is covered in ws-ticket.test.ts.
});
