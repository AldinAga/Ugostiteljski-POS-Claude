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
import { registerLocalWebSocket } from './websocket.js';

/**
 * The kitchen socket through the gateway AS main.ts ASSEMBLES IT: device auth, the ticket store,
 * the gateway's own `/ws` endpoint (@fastify/websocket) registered before the cloud proxy, and the
 * proxy itself, in front of a fake cloud that behaves like KdsGateway (it waits for the `auth`
 * frame, then answers `board:subscribe` with `board:sync`).
 *
 * ws-ticket.test.ts builds the proxy without @fastify/websocket, which is why it never saw the
 * staging defect: with @fastify/websocket registered at the root, its onRoute hook wrapped the
 * proxy's /ws/kds route and closed every kitchen socket (1005) right after the upgrade, before
 * the cloud was ever dialled.
 */

const GATEWAY_ID = 'gateway-1';
const GATEWAY_CREDENTIAL = 'gateway-secret-credential';
const LAN_HOST = '192.168.1.50:3100';
const OWN_ORIGIN = `http://${LAN_HOST}`;

interface Seen {
  url: string;
  headers: http.IncomingHttpHeaders;
  frames: string[];
}

async function startFakeCloud() {
  const seen: Seen[] = [];
  const server = http.createServer((_req, res) => res.end('{}'));
  const wss = new WebSocketServer({ noServer: true });
  server.on('upgrade', (req, socket, head) => {
    const entry: Seen = { url: req.url ?? '', headers: req.headers, frames: [] };
    seen.push(entry);
    wss.handleUpgrade(req, socket, head, (ws) => {
      let authed = false;
      ws.on('message', (raw) => {
        const text = raw.toString();
        entry.frames.push(text);
        const msg = JSON.parse(text) as { type: string; payload?: unknown };
        if (!authed) {
          if (msg.type === 'auth') authed = true;
          return;
        }
        if (msg.type === 'board:subscribe') {
          ws.send(JSON.stringify({ type: 'board:sync', payload: { tickets: [] } }));
        }
      });
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    seen,
    close: async () => {
      for (const client of wss.clients) client.terminate();
      wss.close();
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

function pairKitchen(db: Database.Database) {
  const credential = generateDeviceCredential();
  db.prepare(
    `INSERT INTO device (id, site_id, name, credential_hash, tenant_id, location_id, status, cloud_device_id, device_type)
     VALUES ('kds-1', 'site-test', 'kds-1', ?, 'tenant-a', 'loc-a', 'active', 'cloud-kds-1', 'kds')`
  ).run(sha256Hex(credential));
  return { 'x-device-id': 'kds-1', 'x-device-credential': credential };
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

describe('kitchen socket through the assembled gateway', () => {
  let cloud: Awaited<ReturnType<typeof startFakeCloud>>;
  let app: FastifyInstance;
  let db: Database.Database;
  let kitchen: Record<string, string>;
  let port: number;
  let revoked: boolean;
  const open: WebSocket[] = [];
  const logger = { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} } as any;

  beforeEach(async () => {
    revoked = false;
    cloud = await startFakeCloud();
    db = new Database(':memory:');
    runMigrations(db);
    kitchen = pairKitchen(db);
    app = Fastify();
    const tickets = new WsTicketStore();
    // Same order as main.ts: device auth, ticket route, the gateway's own socket, then the proxy.
    registerDeviceAuth(app, new DeviceAuthService(db, logger), logger, { wsTickets: tickets });
    registerWsTicketRoute(app, tickets);
    await registerLocalWebSocket(app, logger);
    await registerCloudProxy(app, {
      cloudApiUrl: cloud.url,
      deviceId: GATEWAY_ID,
      deviceCredential: GATEWAY_CREDENTIAL,
      linkRevoked: () => revoked,
    });
    await app.listen({ host: '127.0.0.1', port: 0 });
    port = (app.server.address() as AddressInfo).port;
  });

  afterEach(async () => {
    for (const ws of open.splice(0)) {
      ws.on('error', () => {});
      ws.terminate();
    }
    await app.close();
    await cloud.close();
    db.close();
  });

  const ticket = async (): Promise<string> => {
    const res = await app.inject({
      method: 'POST',
      url: '/api/ws-ticket',
      headers: { host: LAN_HOST, ...kitchen },
    });
    expect(res.statusCode).toBe(200);
    return res.json().ticket as string;
  };

  it('stays open, reaches the cloud with the gateway identity and no ticket, and carries frames both ways', async () => {
    const t = await ticket();
    const ws = new WebSocket(`ws://127.0.0.1:${port}/ws/kds?ticket=${t}`, {
      headers: { host: LAN_HOST, origin: OWN_ORIGIN },
    });
    open.push(ws);
    const closes: Array<{ code: number; reason: string }> = [];
    const received: string[] = [];
    ws.on('close', (code, reason) => closes.push({ code, reason: reason.toString() }));
    ws.on('message', (m) => received.push(m.toString()));
    await new Promise<void>((resolve, reject) => {
      ws.once('open', () => resolve());
      ws.once('error', reject);
    });

    ws.send(JSON.stringify({ type: 'auth', payload: { token: 'cloud-ticket' } }));
    ws.send(
      JSON.stringify({ type: 'board:subscribe', payload: { locationId: 'loc-a', stationId: 's1' } })
    );
    await sleep(2_000);

    expect(closes).toEqual([]);
    expect(ws.readyState).toBe(WebSocket.OPEN);
    expect(cloud.seen).toHaveLength(1);
    const upstream = cloud.seen[0]!;
    expect(upstream.url).toBe('/ws/kds');
    expect(upstream.headers['x-device-id']).toBe(GATEWAY_ID);
    expect(upstream.headers['x-device-credential']).toBe(GATEWAY_CREDENTIAL);
    expect(upstream.headers['x-terminal-id']).toBe('cloud-kds-1');
    expect(upstream.frames.map((f) => JSON.parse(f).type)).toEqual(['auth', 'board:subscribe']);
    expect(received.map((m) => JSON.parse(m).type)).toEqual(['board:sync']);
  }, 10_000);

  it('still refuses a reused ticket and a foreign Origin on the assembled gateway', async () => {
    const t = await ticket();
    const first = new WebSocket(`ws://127.0.0.1:${port}/ws/kds?ticket=${t}`, {
      headers: { host: LAN_HOST, origin: OWN_ORIGIN },
    });
    open.push(first);
    await new Promise<void>((resolve, reject) => {
      first.once('open', () => resolve());
      first.once('error', reject);
    });

    const status = (url: string, origin: string) =>
      new Promise<string>((resolve) => {
        const ws = new WebSocket(url, { headers: { host: LAN_HOST, origin } });
        open.push(ws);
        ws.on('unexpected-response', (_req, res) => resolve(String(res.statusCode)));
        ws.on('open', () => resolve('open'));
        ws.on('error', (e) => resolve(e.message));
      });
    expect(await status(`ws://127.0.0.1:${port}/ws/kds?ticket=${t}`, OWN_ORIGIN)).toBe('401');
    const fresh = await ticket();
    expect(await status(`ws://127.0.0.1:${port}/ws/kds?ticket=${fresh}`, 'http://evil.example')).toBe(
      '403'
    );
    // Credential headers are still not a way onto the socket.
    const withHeaders = await new Promise<string>((resolve) => {
      const ws = new WebSocket(`ws://127.0.0.1:${port}/ws/kds`, {
        headers: { host: LAN_HOST, origin: OWN_ORIGIN, ...kitchen },
      });
      open.push(ws);
      ws.on('unexpected-response', (_req, res) => resolve(String(res.statusCode)));
      ws.on('open', () => resolve('open'));
    });
    expect(withHeaders).toBe('401');
    expect(cloud.seen).toHaveLength(1);
  });

  it('a gateway the cloud unlinked refuses the kitchen socket itself', async () => {
    const t = await ticket();
    revoked = true;
    const result = await new Promise<string>((resolve) => {
      const ws = new WebSocket(`ws://127.0.0.1:${port}/ws/kds?ticket=${t}`, {
        headers: { host: LAN_HOST, origin: OWN_ORIGIN },
      });
      open.push(ws);
      ws.on('unexpected-response', (_req, res) => resolve(String(res.statusCode)));
      ws.on('open', () => resolve('open'));
      ws.on('error', (e) => resolve(e.message));
    });
    expect(result).toBe('503');
    expect(cloud.seen).toHaveLength(0);
  });

  it("keeps the gateway's own /ws endpoint working beside the proxy", async () => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`, { headers: kitchen });
    open.push(ws);
    const first = await new Promise<string>((resolve, reject) => {
      ws.once('message', (m) => resolve(m.toString()));
      ws.once('unexpected-response', (_req, res) => reject(new Error(String(res.statusCode))));
      ws.once('error', reject);
    });
    expect(JSON.parse(first).type).toBe('connected');
    expect(cloud.seen).toHaveLength(0);
  });
});
