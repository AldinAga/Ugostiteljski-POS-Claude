import Database from 'better-sqlite3';
import http from 'node:http';
import net from 'node:net';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { WebSocket, WebSocketServer } from 'ws';
import type { FastifyInstance } from 'fastify';
import { runMigrations } from '../database/migrate.js';
import {
  DeviceAuthService,
  generateDeviceCredential,
  registerDeviceAuth,
  sha256Hex,
} from './device-auth.js';
import { WsTicketStore, registerWsTicketRoute } from './ws-ticket.js';
import { createGateway } from './gateway.js';
import { readFileSync } from 'node:fs';
import {
  RESTART_EXIT_CODE,
  createShutdown,
  requestCloudLinkRestart,
  trackConnections,
} from './shutdown.js';
import { InFlightWork, inFlightWork } from './in-flight.js';
import { registerCloudProxy } from '../api/cloud-proxy.js';
import { registerLocalWebSocket } from '../api/websocket.js';

/**
 * The post-link self-restart (main.ts `shutdown('cloud-link')`) has to END. On staging the
 * process logged "Shutting down", stopped its workers and then never exited, because
 * `gateway.close()` waits for every connection to finish and some never do on their own:
 * a socket in the middle of a request (Node stops enforcing headersTimeout once close starts),
 * a WebSocket peer that does not answer the close frame, a proxied call the cloud has not
 * answered yet. Each of those is opened here against a gateway assembled like main.ts's.
 */

const LAN_HOST = '192.168.1.50:3100';
const OWN_ORIGIN = `http://${LAN_HOST}`;
const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } as any;

interface Harness {
  app: FastifyInstance;
  db: Database.Database;
  port: number;
  cleanup: () => Promise<void>;
}

async function assembleGateway(
  extraRoutes?: (app: FastifyInstance, db: Database.Database) => void
): Promise<Harness> {
  // A cloud that accepts sockets and HTTP calls and never answers either.
  const cloud = http.createServer(() => {});
  const cloudWss = new WebSocketServer({ noServer: true });
  cloud.on('upgrade', (req, socket, head) => cloudWss.handleUpgrade(req, socket, head, () => {}));
  await new Promise<void>((resolve) => cloud.listen(0, '127.0.0.1', resolve));

  const db = new Database(':memory:');
  runMigrations(db);
  const app = createGateway({} as never, logger);
  const tickets = new WsTicketStore();
  registerDeviceAuth(app, new DeviceAuthService(db, logger), logger, { wsTickets: tickets });
  registerWsTicketRoute(app, tickets);
  await registerLocalWebSocket(app, logger);
  await registerCloudProxy(app, {
    cloudApiUrl: `http://127.0.0.1:${(cloud.address() as AddressInfo).port}`,
    deviceId: 'gateway-1',
    deviceCredential: 'gateway-secret',
  });
  extraRoutes?.(app, db);
  await app.listen({ host: '127.0.0.1', port: 0 });
  return {
    app,
    db,
    port: (app.server.address() as AddressInfo).port,
    cleanup: async () => {
      for (const c of cloudWss.clients) c.terminate();
      cloudWss.close();
      cloud.closeAllConnections();
      await new Promise<void>((resolve) => cloud.close(() => resolve()));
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

/** A raw TCP client: it does exactly what it is told and nothing else (no close handshake). */
async function rawClient(port: number, bytes: string, waitForReply: boolean): Promise<net.Socket> {
  const socket = net.connect(port, '127.0.0.1');
  socket.on('error', () => {});
  await new Promise((resolve) => socket.once('connect', resolve));
  socket.write(bytes);
  if (waitForReply) await new Promise((resolve) => socket.once('data', resolve));
  return socket;
}

const upgrade = (path: string, headers: Record<string, string>) =>
  `GET ${path} HTTP/1.1\r\n${Object.entries(headers)
    .map(([k, v]) => `${k}: ${v}\r\n`)
    .join(
      ''
    )}Upgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n\r\n`;

describe('gateway shutdown', () => {
  const toClose: Array<() => void> = [];
  let harness: Harness | null = null;

  afterEach(async () => {
    for (const close of toClose.splice(0)) close();
    if (harness) {
      if (harness.app.server.listening) harness.app.server.closeAllConnections();
      await harness.cleanup();
      harness = null;
    }
  });

  it('exits within the deadline with kitchen sockets, a keep-alive and stuck requests open', async () => {
    harness = await assembleGateway();
    const { app, db, port } = harness;
    const kitchen = pairKitchen(db);
    const connections = trackConnections(app.server);

    // A kitchen screen through the cloud proxy.
    const ticket = (
      await app.inject({
        method: 'POST',
        url: '/api/ws-ticket',
        headers: { host: LAN_HOST, ...kitchen },
      })
    ).json().ticket as string;
    const kds = new WebSocket(`ws://127.0.0.1:${port}/ws/kds?ticket=${ticket}`, {
      headers: { host: LAN_HOST, origin: OWN_ORIGIN },
    });
    kds.on('error', () => {});
    await new Promise((resolve) => kds.once('open', resolve));
    toClose.push(() => kds.terminate());

    // A socket on the gateway's own /ws whose peer never answers the close frame.
    const deafLocal = await rawClient(port, upgrade('/ws', kitchen), true);
    toClose.push(() => deafLocal.destroy());
    // The same through the proxy.
    const freshTicket = (
      await app.inject({
        method: 'POST',
        url: '/api/ws-ticket',
        headers: { host: LAN_HOST, ...kitchen },
      })
    ).json().ticket as string;
    const deafKds = await rawClient(
      port,
      upgrade(`/ws/kds?ticket=${freshTicket}`, { Host: LAN_HOST, Origin: OWN_ORIGIN }),
      true
    );
    toClose.push(() => deafKds.destroy());

    // An idle keep-alive connection (a till between polls).
    const agent = new http.Agent({ keepAlive: true });
    toClose.push(() => agent.destroy());
    await new Promise<void>((resolve) =>
      http.get({ host: '127.0.0.1', port, path: '/api/ws-ticket', agent }, (res) => {
        res.resume();
        res.on('end', () => resolve());
      })
    );
    // A request whose headers never finish, and a proxied call the cloud never answers.
    const partial = await rawClient(port, 'GET /api/ws-ticket HTTP/1.1\r\nHost: x\r\n', false);
    toClose.push(() => partial.destroy());
    const inflight = await rawClient(
      port,
      `GET /api/backend/orders HTTP/1.1\r\nHost: ${LAN_HOST}\r\nx-device-id: kds-1\r\nx-device-credential: ${kitchen['x-device-credential']}\r\n\r\n`,
      false
    );
    toClose.push(() => inflight.destroy());
    await new Promise((resolve) => setTimeout(resolve, 200));

    const exit = vi.fn();
    const dbClosed = vi.fn();
    const error = vi.fn();
    const shutdown = createShutdown({
      logger: { ...logger, error },
      work: inFlightWork, // fed by createGateway: the proxied call and the sockets must settle too
      gateway: app,
      connections,
      stops: [{ name: 'workers', run: () => {} }],
      after: [{ name: 'database', run: dbClosed }],
      exit,
      // The forced close happens after the grace; the hard deadline is far away, so a pass here
      // can only come from the forced close, never from the deadline exit.
      graceMs: 300,
      deadlineMs: 10_000,
    });
    const started = Date.now();
    const done = shutdown('cloud-link');
    await vi.waitFor(() => expect(exit).toHaveBeenCalled(), { timeout: 5_000, interval: 50 });
    await done;

    expect(Date.now() - started).toBeLessThan(5_000);
    expect(error).not.toHaveBeenCalledWith(
      expect.objectContaining({ pendingStep: expect.anything() }),
      expect.any(String)
    );
    expect(exit).toHaveBeenCalledTimes(1);
    expect(exit).toHaveBeenCalledWith(0);
    expect(dbClosed).toHaveBeenCalledTimes(1);
    expect(app.server.listening).toBe(false);
  }, 20_000);

  it('a step that never finishes still exits at the deadline, naming that step', async () => {
    harness = await assembleGateway();
    const exit = vi.fn();
    const error = vi.fn();
    const shutdown = createShutdown({
      logger: { ...logger, error },
      gateway: harness.app,
      connections: trackConnections(harness.app.server),
      work: new InFlightWork(),
      stops: [{ name: 'stuck-worker', run: () => new Promise<void>(() => {}) }],
      after: [],
      exit,
      deadlineMs: 300,
    });
    void shutdown('cloud-link');
    await vi.waitFor(() => expect(exit).toHaveBeenCalledWith(0), { timeout: 2_000 });
    expect(error).toHaveBeenCalledWith(
      expect.objectContaining({ pendingStep: 'stuck-worker' }),
      expect.any(String)
    );
    // The hard exit is the last word: a late finish must not call exit a second time.
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(exit).toHaveBeenCalledTimes(1);
  });

  it('a handler awaiting a slow upstream still writes after its socket is forced closed, and the database closes after it', async () => {
    // A fiscal-like route: wait on the network, then record the answer locally. The upstream
    // answers well after the forced close (grace 300 ms) and well before the deadline.
    let releaseUpstream: () => void = () => {};
    const upstreamAnswered = new Promise<void>((resolve) => {
      releaseUpstream = resolve;
    });
    let handlerStarted: () => void = () => {};
    const started = new Promise<void>((resolve) => {
      handlerStarted = resolve;
    });
    harness = await assembleGateway((app, db) => {
      db.exec('CREATE TABLE probe_answers (answer TEXT NOT NULL)');
      app.post('/api/probe/slow-write', async () => {
        handlerStarted();
        await upstreamAnswered;
        db.prepare('INSERT INTO probe_answers (answer) VALUES (?)').run('signed');
        return { ok: true };
      });
    });
    const { app, db, port } = harness;
    const kitchen = pairKitchen(db);
    const connections = trackConnections(app.server);
    const client = await rawClient(
      port,
      `POST /api/probe/slow-write HTTP/1.1\r\nHost: ${LAN_HOST}\r\nx-device-id: kds-1\r\nx-device-credential: ${kitchen['x-device-credential']}\r\nContent-Length: 0\r\n\r\n`,
      false
    );
    toClose.push(() => client.destroy());
    await started;

    const exit = vi.fn();
    const rowsAtClose: number[] = [];
    const shutdown = createShutdown({
      logger,
      gateway: app,
      connections,
      work: inFlightWork, // the tracker createGateway feeds
      stops: [],
      after: [
        {
          name: 'database',
          run: () => {
            rowsAtClose.push(
              (db.prepare('SELECT COUNT(*) AS n FROM probe_answers').get() as { n: number }).n
            );
            db.close();
          },
        },
      ],
      exit,
      graceMs: 300,
      deadlineMs: 10_000,
    });
    const done = shutdown('cloud-link');
    // Past the grace: the socket has been destroyed, the handler is still waiting.
    await new Promise((resolve) => setTimeout(resolve, 800));
    expect(client.destroyed || client.readableEnded).toBe(true);
    expect(rowsAtClose).toEqual([]);
    expect(exit).not.toHaveBeenCalled();

    releaseUpstream();
    await done;
    expect(rowsAtClose).toEqual([1]);
    expect(exit).toHaveBeenCalledWith(0);
  }, 15_000);

  it('a worker tick still running at the deadline is named, and the database is left open', async () => {
    harness = await assembleGateway();
    const exit = vi.fn();
    const error = vi.fn();
    const dbClosed = vi.fn();
    const work = new InFlightWork();
    void work.track('outbox-worker', new Promise<void>(() => {}));
    const shutdown = createShutdown({
      logger: { ...logger, error },
      gateway: harness.app,
      connections: trackConnections(harness.app.server),
      work,
      stops: [],
      after: [{ name: 'database', run: dbClosed }],
      exit,
      graceMs: 100,
      deadlineMs: 500,
    });
    void shutdown('SIGTERM');
    await vi.waitFor(() => expect(exit).toHaveBeenCalledWith(0), { timeout: 2_000 });
    expect(error).toHaveBeenCalledWith(
      expect.objectContaining({ pendingStep: 'in-flight work', pendingWork: ['outbox-worker'] }),
      expect.any(String)
    );
    // Exiting without close() is safe for SQLite; a write against a closed handle is not.
    expect(dbClosed).not.toHaveBeenCalled();
  });

  it('runs once when SIGTERM arrives during the cloud-link restart', async () => {
    harness = await assembleGateway();
    const exit = vi.fn();
    const stop = vi.fn();
    const shutdown = createShutdown({
      logger,
      gateway: harness.app,
      connections: trackConnections(harness.app.server),
      work: new InFlightWork(),
      stops: [{ name: 'workers', run: stop }],
      after: [],
      exit,
      deadlineMs: 5_000,
    });
    await Promise.all([shutdown('cloud-link'), shutdown('SIGTERM')]);
    expect(stop).toHaveBeenCalledTimes(1);
    expect(exit).toHaveBeenCalledTimes(1);
  });

  // WinSW reports a child that exits 0 as a clean stop, so Windows recovery never restarts it.
  it('cloud-link restart exits with RESTART_EXIT_CODE (non-zero), not 0', async () => {
    harness = await assembleGateway();
    const exit = vi.fn();
    const shutdown = createShutdown({
      logger,
      gateway: harness.app,
      connections: trackConnections(harness.app.server),
      work: new InFlightWork(),
      stops: [],
      after: [],
      exit,
      deadlineMs: 5_000,
    });
    await shutdown('cloud-link', RESTART_EXIT_CODE);
    expect(exit).toHaveBeenCalledWith(75);
  });

  it('requestCloudLinkRestart asks for code 75', () => {
    const shutdown = vi.fn();
    requestCloudLinkRestart(shutdown);
    expect(shutdown).toHaveBeenCalledWith('cloud-link', 75);
  });

  // main.ts cannot be imported (it boots the gateway), so both restart call sites -- the
  // POST /api/cloud-link one and the claim-watcher timer -- are pinned by reading its source:
  // each must go through the helper, and no call may name 'cloud-link' with a bare exit code.
  it('both cloud-link restart call sites in main.ts use requestCloudLinkRestart', () => {
    const source = readFileSync(new URL('../main.ts', import.meta.url), 'utf8');
    expect(source).not.toMatch(/shutdown\(\s*'cloud-link'/);
    expect(source).toMatch(/onLinked:\s*\(\)\s*=>\s*requestCloudLinkRestart\(shutdown\)/);
    expect(source).toMatch(/setTimeout\(\(\)\s*=>\s*requestCloudLinkRestart\(shutdown\),\s*500\)/);
  });
});
