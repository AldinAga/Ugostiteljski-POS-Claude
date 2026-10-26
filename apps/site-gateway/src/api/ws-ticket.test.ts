import Fastify, { type FastifyInstance } from 'fastify';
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
import { WsTicketStore, registerWsTicketRoute } from '../core/ws-ticket.js';
import { registerCloudProxy } from './cloud-proxy.js';

/**
 * The kitchen screen's WebSocket, end to end: a REAL gateway (device auth, ticket route, proxy)
 * in front of a REAL fake cloud that records the handshake it receives. A browser cannot send the
 * credential headers on a handshake, so the socket is opened with a single-use ticket instead.
 */

const GATEWAY_ID = 'gateway-1';
const GATEWAY_CREDENTIAL = 'gateway-secret-credential';
const LAN_HOST = '192.168.1.50:3100';
const OWN_ORIGIN = `http://${LAN_HOST}`;

interface Seen {
  url: string;
  headers: http.IncomingHttpHeaders;
}

async function startUpstream() {
  const wsSeen: Seen[] = [];
  const server = http.createServer((_req, res) => res.end('{}'));
  const wss = new WebSocketServer({ noServer: true });
  server.on('upgrade', (req, socket, head) => {
    wsSeen.push({ url: req.url ?? '', headers: req.headers });
    wss.handleUpgrade(req, socket, head, (ws) => ws.send('hello-from-cloud'));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    wsSeen,
    close: async () => {
      wss.close();
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

function pairTerminal(db: Database.Database, id: string, deviceType: 'pos' | 'kds') {
  const credential = generateDeviceCredential();
  db.prepare(
    `INSERT INTO device (id, site_id, name, credential_hash, tenant_id, location_id, status, cloud_device_id, device_type)
     VALUES (?, 'site-test', ?, ?, 'tenant-a', 'loc-a', 'active', ?, ?)`
  ).run(id, id, sha256Hex(credential), `cloud-${id}`, deviceType);
  return { 'x-device-id': id, 'x-device-credential': credential };
}

describe('kitchen WebSocket ticket', () => {
  let upstream: Awaited<ReturnType<typeof startUpstream>>;
  let app: FastifyInstance;
  let db: Database.Database;
  let kitchen: Record<string, string>;
  let till: Record<string, string>;
  let nowMs: number;
  let port: number;
  const logger = { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} } as any;

  beforeEach(async () => {
    nowMs = 1_000_000;
    upstream = await startUpstream();
    db = new Database(':memory:');
    runMigrations(db);
    kitchen = pairTerminal(db, 'kds-1', 'kds');
    till = pairTerminal(db, 'till-1', 'pos');
    app = Fastify();
    const tickets = new WsTicketStore(() => nowMs);
    registerDeviceAuth(app, new DeviceAuthService(db, logger), logger, { wsTickets: tickets });
    registerWsTicketRoute(app, tickets);
    await registerCloudProxy(app, {
      cloudApiUrl: upstream.url,
      deviceId: GATEWAY_ID,
      deviceCredential: GATEWAY_CREDENTIAL,
    });
    await app.listen({ host: '127.0.0.1', port: 0 });
    port = (app.server.address() as AddressInfo).port;
  });

  afterEach(async () => {
    await app.close();
    await upstream.close();
    db.close();
  });

  const getTicket = async (headers: Record<string, string>) => {
    const res = await app.inject({
      method: 'POST',
      url: '/api/ws-ticket',
      headers: { host: LAN_HOST, ...headers },
    });
    return { status: res.statusCode, body: res.json() };
  };

  const connect = (
    query: string,
    headers: Record<string, string> = { host: LAN_HOST, origin: OWN_ORIGIN }
  ) =>
    new Promise<{ message?: string; error?: string }>((resolve) => {
      const ws = new WebSocket(`ws://127.0.0.1:${port}/ws/kds${query}`, { headers });
      ws.on('message', (m) => {
        ws.close();
        resolve({ message: m.toString() });
      });
      ws.on('unexpected-response', (_req, res) => resolve({ error: String(res.statusCode) }));
      ws.on('error', (e) => resolve({ error: e.message }));
    });

  it('a kitchen terminal gets a random ticket, and it works exactly once', async () => {
    const { status, body } = await getTicket(kitchen);
    expect(status).toBe(200);
    expect(body.ticket).toMatch(/^[0-9a-f]{64}$/);

    const first = await connect(`?ticket=${body.ticket}`);
    expect(first.message).toBe('hello-from-cloud');
    const second = await connect(`?ticket=${body.ticket}`);
    expect(second.error).toBe('401');
    expect(upstream.wsSeen).toHaveLength(1);
  });

  it('refuses an expired ticket', async () => {
    const { body } = await getTicket(kitchen);
    nowMs += 30_001;
    const result = await connect(`?ticket=${body.ticket}`);
    expect(result.error).toBe('401');
    expect(upstream.wsSeen).toHaveLength(0);
  });

  it('a till cannot get a ticket', async () => {
    const { status, body } = await getTicket(till);
    expect(status).toBe(403);
    expect(body.ticket).toBeUndefined();
  });

  it('a request with no credential cannot get a ticket', async () => {
    const { status } = await getTicket({});
    expect(status).toBe(401);
  });

  it('refuses a handshake with no ticket, even with valid credential headers', async () => {
    const result = await connect('', { host: LAN_HOST, origin: OWN_ORIGIN, ...kitchen });
    expect(result.error).toBe('401');
    expect(upstream.wsSeen).toHaveLength(0);
  });

  it('refuses a ticket nobody issued', async () => {
    const result = await connect(`?ticket=${'0'.repeat(64)}`);
    expect(result.error).toBe('401');
  });

  it('refuses a foreign Origin even with a valid ticket', async () => {
    const { body } = await getTicket(kitchen);
    const result = await connect(`?ticket=${body.ticket}`, {
      host: LAN_HOST,
      origin: 'http://evil.example',
    });
    expect(result.error).toBe('403');
    expect(upstream.wsSeen).toHaveLength(0);
  });

  it('forwards the gateway headers and the terminal, and no ticket, to the cloud', async () => {
    const { body } = await getTicket(kitchen);
    const result = await connect(`?ticket=${body.ticket}&token=t`, {
      host: LAN_HOST,
      origin: OWN_ORIGIN,
      'x-terminal-id': 'evil',
    });
    expect(result.message).toBe('hello-from-cloud');
    const seen = upstream.wsSeen[0]!;
    expect(seen.url).toBe('/ws/kds?token=t');
    expect(seen.url).not.toContain('ticket');
    expect(seen.headers['x-device-id']).toBe(GATEWAY_ID);
    expect(seen.headers['x-device-credential']).toBe(GATEWAY_CREDENTIAL);
    expect(seen.headers['x-terminal-id']).toBe('cloud-kds-1');
  });

  it('refuses a ticket whose terminal was revoked after it was issued', async () => {
    const { body } = await getTicket(kitchen);
    db.prepare(`UPDATE device SET status = 'revoked' WHERE id = 'kds-1'`).run();
    const result = await connect(`?ticket=${body.ticket}`);
    expect(result.error).toBe('401');
  });
});
