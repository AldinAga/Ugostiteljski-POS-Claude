import Fastify, { type FastifyInstance } from 'fastify';
import Database from 'better-sqlite3';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Config } from '../config/index.js';
import { HardLockManager, installHardLock } from '../components/hard-lock.js';
import { WebSocket } from 'ws';
import { runMigrations } from '../database/migrate.js';
import {
  DeviceAuthService,
  generateDeviceCredential,
  registerDeviceAuth,
  sha256Hex,
} from '../core/device-auth.js';
import { WsTicketStore, registerWsTicketRoute } from '../core/ws-ticket.js';
import { LocalKdsService } from '../components/kds/local-kds.service.js';
import { KdsChangeWatcher } from '../components/kds/kds-change-watcher.js';
import { judgeTerminalLink, registerCloudProxy } from './cloud-proxy.js';
import { registerLocalWebSocket } from './websocket.js';
import type { LocalBoardFn } from './kds-local-routes.js';

/**
 * The kitchen socket without the cloud (T-044, /ws/kds-local): a REAL gateway (device auth, ticket
 * route, local kitchen routes, the socket) over real SQLite and real `ws` clients, in front of a
 * fake cloud that only counts what reaches it. The cloud must never be contacted.
 */

const LAN_HOST = '192.168.1.50:3100';
const OWN_ORIGIN = `http://${LAN_HOST}`;
const NOW = Date.parse('2026-12-23T10:00:00.000Z');
const NOW_ISO = new Date(NOW).toISOString();
const logger = { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} } as any;

type Frame = { type: string; payload?: any };

describe('local kitchen WebSocket (/ws/kds-local)', () => {
  let db: Database.Database;
  let app: FastifyInstance;
  let cloud: http.Server;
  let cloudHits: number;
  let port: number;
  let licence: { isLocked: boolean; reasonCode?: string; plainExpiry?: boolean };
  let watcher: KdsChangeWatcher;
  let screen: Record<string, string>;
  let sockets: WebSocket[];
  let serverSockets: Set<import('node:net').Socket>;
  const board: { build: LocalBoardFn | null } = { build: null };
  // What the gateway knows about its link to the cloud, as main.ts reads it per call.
  let link: { revoked: boolean; offlinePossible: boolean; misses: number };
  // Off by default: most tests look at the socket's own licence check. The ones that turn it on
  // run the REAL hard lock in front of the ticket route, as main.ts does.
  let enforceHardLock: boolean;
  let socketOptions: { pingMs?: number; allowedHostnames?: string[]; maxPerDevice?: number };

  function pair(id: string, type: string, tenant = 'tenant-a', location: string | null = 'loc-a') {
    const credential = generateDeviceCredential();
    db.prepare(
      `INSERT INTO device (id, site_id, name, credential_hash, tenant_id, location_id, status, cloud_device_id, device_type)
       VALUES (?, 'site', ?, ?, ?, ?, 'active', ?, ?)`
    ).run(id, id, sha256Hex(credential), tenant, location, `cloud-${id}`, type);
    return { 'x-device-id': id, 'x-device-credential': credential };
  }

  function seedItem(id: string, orderId: string, status: 'queued' | 'preparing' | 'ready') {
    db.prepare(
      `INSERT OR IGNORE INTO local_orders
         (id, tenant_id, location_id, table_id, business_date, local_sequence)
       VALUES (?, 'tenant-a', 'loc-a', NULL, '2026-12-23', 1)`
    ).run(orderId);
    db.prepare(
      `INSERT INTO local_order_items
         (id, local_order_id, product_name, quantity, unit_price_minor, line_total_minor, status)
       VALUES (?, ?, 'Jelo', 1, 100, 100, 'sent')`
    ).run(id, orderId);
    db.prepare(
      `INSERT INTO local_kds_items
         (tenant_id, item_id, location_id, local_order_id, station_id, status, sent_at, updated_at)
       VALUES ('tenant-a', ?, 'loc-a', ?, 'grill', ?, ?, ?)`
    ).run(id, orderId, status, '2026-12-23T09:50:00.000Z', NOW_ISO);
  }

  const ticketFor = async (who = screen) => {
    const res = await app.inject({
      method: 'POST',
      url: '/api/ws-ticket',
      headers: { host: LAN_HOST, ...who },
    });
    return res.json().ticket as string;
  };

  /** Opens the socket and records every frame and the close code. */
  async function open(
    opts: { ticket?: string; headers?: Record<string, string> } = {}
  ): Promise<{ ws: WebSocket; frames: Frame[]; closed: Promise<number>; opened: Promise<void> }> {
    const ticket = opts.ticket ?? (await ticketFor());
    const ws = new WebSocket(`ws://127.0.0.1:${port}/ws/kds-local?ticket=${ticket}`, {
      headers: opts.headers ?? { host: LAN_HOST, origin: OWN_ORIGIN },
    });
    sockets.push(ws);
    const frames: Frame[] = [];
    ws.on('message', (m) => frames.push(JSON.parse(m.toString())));
    const closed = new Promise<number>((resolve) => {
      ws.on('close', (code) => resolve(code));
      ws.on('unexpected-response', (_req, res) => {
        res.destroy();
        resolve(res.statusCode ?? 0);
      });
      ws.on('error', () => resolve(-1));
    });
    const opened = new Promise<void>((resolve) => ws.on('open', () => resolve()));
    return { ws, frames, closed, opened };
  }
  const subscribe = (ws: WebSocket, locationId = 'loc-a', stationId = 'grill') =>
    ws.send(JSON.stringify({ type: 'board:subscribe', payload: { locationId, stationId } }));
  const until = async (test: () => boolean, ms = 3000) => {
    const end = Date.now() + ms;
    while (!test()) {
      if (Date.now() > end) throw new Error('timed out waiting');
      await new Promise((r) => setTimeout(r, 10));
    }
  };

  beforeEach(async () => {
    cloudHits = 0;
    cloud = http.createServer((_req, res) => {
      cloudHits++;
      res.statusCode = 503;
      res.end('{}');
    });
    cloud.on('upgrade', (_req, socket) => {
      cloudHits++;
      socket.destroy();
    });
    await new Promise<void>((resolve) => cloud.listen(0, '127.0.0.1', resolve));
    const cloudUrl = `http://127.0.0.1:${(cloud.address() as AddressInfo).port}`;

    db = new Database(':memory:');
    runMigrations(db);
    screen = pair('kds-1', 'kds');
    licence = { isLocked: false };
    link = { revoked: false, offlinePossible: true, misses: 0 };
    enforceHardLock = false;
    socketOptions = { maxPerDevice: 2 };
    sockets = [];
    serverSockets = new Set();
    board.build = null;
    watcher = new KdsChangeWatcher(db, { intervalMs: 20, now: () => NOW });

    await buildApp(cloudUrl);
  });

  /** The gateway under test; rebuilt by restartWith() for tests that need other socket options. */
  async function buildApp(cloudUrl: string) {
    app = Fastify();
    const tickets = new WsTicketStore();
    registerDeviceAuth(app, new DeviceAuthService(db, logger), logger, { wsTickets: tickets });
    const lock = new HardLockManager({} as Config, {} as any, logger);
    vi.spyOn(lock, 'getHardLockState').mockImplementation(
      async () =>
        (enforceHardLock ? licence : { isLocked: false }) as Awaited<
          ReturnType<HardLockManager['getHardLockState']>
        >
    );
    installHardLock(app, lock);
    registerWsTicketRoute(app, tickets);
    await registerLocalWebSocket(app, logger, {
      boardSource: board,
      getLicenceState: async () => licence,
      watcher,
      currentDevice: (id) => new DeviceAuthService(db, logger).authenticateById(id),
      checkTerminalLink: (device) =>
        judgeTerminalLink(device, {
          linkRevoked: () => link.revoked,
          offlineLinkPossible: () => link.offlinePossible,
          offlineLinkMisses: () => link.misses,
        }),
      ...socketOptions,
    });
    await registerCloudProxy(app, {
      cloudApiUrl: cloudUrl,
      deviceId: 'gateway-1',
      deviceCredential: 'gateway-secret',
      localKds: {
        service: new LocalKdsService(db, logger, { now: () => new Date(NOW) }),
        getLicenceState: async () => licence,
        onLocalBoard: (build) => {
          board.build = build;
        },
      },
    });
    await app.listen({ host: '127.0.0.1', port: 0 });
    // Upgraded and rejected-upgrade sockets are no longer tracked by closeAllConnections().
    app.server.on('connection', (s) => serverSockets.add(s));
    port = (app.server.address() as AddressInfo).port;
  }

  async function restartWith(options: typeof socketOptions) {
    for (const ws of sockets) ws.terminate();
    for (const s of serverSockets) s.destroy();
    app.server.closeAllConnections();
    await app.close();
    socketOptions = options;
    serverSockets = new Set();
    await buildApp(`http://127.0.0.1:${(cloud.address() as AddressInfo).port}`);
  }

  afterEach(async () => {
    for (const ws of sockets) ws.terminate();
    for (const s of serverSockets) s.destroy();
    app.server.closeAllConnections();
    await app.close();
    cloud.closeAllConnections();
    await new Promise<void>((resolve) => cloud.close(() => resolve()));
    db.close();
  });

  it('answers board:subscribe with the local board, as the route would, and never asks the cloud', async () => {
    seedItem('i-1', 'o-1', 'queued');
    const s = await open();
    await s.opened;
    s.ws.send(JSON.stringify({ type: 'auth', payload: { token: 'ignored' } }));
    subscribe(s.ws);
    await until(() => s.frames.some((f) => f.type === 'board:sync'));

    const sync = s.frames.find((f) => f.type === 'board:sync')!;
    expect(sync.payload.source).toBe('local');
    expect(sync.payload.licenceLock).toBeNull();
    expect(
      sync.payload.orders.map((o: { id?: string; orderId?: string }) => o.id ?? o.orderId)
    ).toContain('o-1');

    // The shape kds-web reads from GET /kds/board (one builder serves the route and the socket).
    expect(Object.keys(sync.payload).sort()).toEqual(
      [
        'licenceLock',
        'lastSyncedAt',
        'mirrorEmpty',
        'orders',
        'otherStationCount',
        'pendingSyncCount',
        'source',
        'station',
        'stationFilter',
        'unroutedCount',
      ].sort()
    );
    expect(cloudHits).toBe(0);
  });

  it('pushes order:updated, with the order id only, when the kitchen row changes', async () => {
    seedItem('i-1', 'o-1', 'queued');
    const s = await open();
    await s.opened;
    subscribe(s.ws);
    await until(() => s.frames.some((f) => f.type === 'board:sync'));

    db.prepare(
      `UPDATE local_kds_items SET status = 'preparing', local_revision = local_revision + 1
       WHERE item_id = 'i-1'`
    ).run();
    await until(() => s.frames.some((f) => f.type === 'order:updated'));

    expect(s.frames.find((f) => f.type === 'order:updated')).toEqual({
      type: 'order:updated',
      payload: { orderId: 'o-1' },
    });
    expect(cloudHits).toBe(0);
  });

  it('a change that only flips the status (a cloud snapshot applied) is pushed too', async () => {
    seedItem('i-1', 'o-1', 'queued');
    const s = await open();
    await s.opened;
    subscribe(s.ws);
    await until(() => s.frames.some((f) => f.type === 'board:sync'));

    db.prepare("UPDATE local_kds_items SET status = 'ready' WHERE item_id = 'i-1'").run();
    await until(() => s.frames.some((f) => f.type === 'order:updated'));
  });

  it('says nothing when nothing changed, and not about another location', async () => {
    seedItem('i-1', 'o-1', 'queued');
    const s = await open();
    await s.opened;
    subscribe(s.ws);
    await until(() => s.frames.some((f) => f.type === 'board:sync'));

    db.prepare(
      `INSERT INTO local_orders (id, tenant_id, location_id, business_date, local_sequence)
       VALUES ('o-x', 'tenant-a', 'loc-b', '2026-12-23', 1)`
    ).run();
    db.prepare(
      `INSERT INTO local_kds_items
         (tenant_id, item_id, location_id, local_order_id, station_id, status, sent_at, updated_at)
       VALUES ('tenant-a', 'i-x', 'loc-b', 'o-x', 'grill', 'queued', ?, ?)`
    ).run('2026-12-23T09:50:00.000Z', NOW_ISO);
    await new Promise((r) => setTimeout(r, 120));

    expect(s.frames.filter((f) => f.type === 'order:updated')).toHaveLength(0);
  });

  it('sends a fresh board:sync on board:snapshot:request', async () => {
    const s = await open();
    await s.opened;
    subscribe(s.ws);
    await until(() => s.frames.length === 1);
    s.ws.send(JSON.stringify({ type: 'board:snapshot:request' }));
    await until(() => s.frames.filter((f) => f.type === 'board:sync').length === 2);
  });

  it('closes 4403 when the frame names another location than the device has', async () => {
    const s = await open();
    await s.opened;
    subscribe(s.ws, 'loc-other');
    expect(await s.closed).toBe(4403);
    expect(s.frames).toHaveLength(0);
  });

  it('closes 4400 on a frame that is not JSON and 1009 on one over 4 KB', async () => {
    const a = await open();
    await a.opened;
    a.ws.send('not json');
    expect(await a.closed).toBe(4400);

    const b = await open();
    await b.opened;
    b.ws.send(JSON.stringify({ type: 'auth', payload: { token: 'x'.repeat(5000) } }));
    expect(await b.closed).toBe(1009);
  });

  it('the ticket opens exactly one socket; the credential headers alone do not open one', async () => {
    const ticket = await ticketFor();
    const first = await open({ ticket });
    await first.opened;
    const second = await open({ ticket });
    expect(await second.closed).toBe(401);

    const noTicket = new WebSocket(`ws://127.0.0.1:${port}/ws/kds-local`, {
      headers: { host: LAN_HOST, origin: OWN_ORIGIN, ...screen },
    });
    sockets.push(noTicket);
    const status = await new Promise<number>((resolve) => {
      noTicket.on('unexpected-response', (_req, res) => {
        res.destroy();
        resolve(res.statusCode ?? 0);
      });
      noTicket.on('error', () => resolve(-1));
    });
    expect(status).toBe(401);
  });

  it('a till cannot get a ticket for it', async () => {
    const till = pair('till-1', 'pos');
    const res = await app.inject({
      method: 'POST',
      url: '/api/ws-ticket',
      headers: { host: LAN_HOST, ...till },
    });
    expect(res.statusCode).toBe(403);
  });

  it('closes 4403 for a page on another origin, even with a valid ticket', async () => {
    const s = await open({ headers: { host: LAN_HOST, origin: 'http://evil.example' } });
    expect(await s.closed).toBe(4403);
  });

  it('closes 4423 when the licence refuses the kitchen, now and while the socket is open', async () => {
    licence = { isLocked: true, reasonCode: 'ENTITLEMENT_SUSPENDED' };
    const a = await open();
    await a.opened;
    subscribe(a.ws);
    expect(await a.closed).toBe(4423);

    licence = { isLocked: false };
    seedItem('i-1', 'o-1', 'queued');
    const b = await open();
    await b.opened;
    subscribe(b.ws);
    await until(() => b.frames.some((f) => f.type === 'board:sync'));
    licence = { isLocked: true, reasonCode: 'ENTITLEMENT_SUSPENDED' };
    db.prepare(`UPDATE local_kds_items SET local_revision = local_revision + 1`).run();
    expect(await b.closed).toBe(4423);
  });

  it('a plain expiry keeps the kitchen open and says so on the board', async () => {
    licence = { isLocked: true, reasonCode: 'ENTITLEMENT_EXPIRED', plainExpiry: true };
    const s = await open();
    await s.opened;
    subscribe(s.ws);
    await until(() => s.frames.some((f) => f.type === 'board:sync'));
    expect(s.frames[0]!.payload.licenceLock).toBe('expired');
  });

  it('closes 4403 once the cloud has refused this screen (never a board to a refused terminal)', async () => {
    // The cloud answers this screen 401 on a board read: the route remembers the refusal.
    cloud.removeAllListeners('request');
    cloud.on('request', (_req, res) => {
      cloudHits++;
      res.statusCode = 401;
      res.setHeader('content-type', 'application/json');
      res.end('{"statusCode":401}');
    });
    await app.inject({
      method: 'GET',
      url: '/api/backend/kds/board?stationId=grill',
      headers: { host: LAN_HOST, ...screen },
    });
    const hitsAfterRead = cloudHits;
    expect(hitsAfterRead).toBeGreaterThan(0);

    const s = await open();
    await s.opened;
    subscribe(s.ws);
    expect(await s.closed).toBe(4403);
    expect(cloudHits).toBe(hitsAfterRead);
  });

  it('refuses the third socket of one device (limit 2 in this test) and frees the slot on close', async () => {
    const a = await open();
    const b = await open();
    await Promise.all([a.opened, b.opened]);
    const c = await open();
    expect(await c.closed).toBe(4429);

    a.ws.close();
    await a.closed;
    await new Promise((r) => setTimeout(r, 50));
    const d = await open();
    await d.opened;
    subscribe(d.ws);
    await until(() => d.frames.some((f) => f.type === 'board:sync'));
  });

  it('stops watching when the last socket closes', async () => {
    seedItem('i-1', 'o-1', 'queued');
    const s = await open();
    await s.opened;
    subscribe(s.ws);
    await until(() => s.frames.length > 0);
    s.ws.close();
    await s.closed;
    await new Promise((r) => setTimeout(r, 60));
    // No place left: a tick reports to nobody and the timer is gone.
    expect((watcher as unknown as { places: Map<string, unknown> }).places.size).toBe(0);
    expect((watcher as unknown as { timer: unknown }).timer).toBeNull();
  });

  describe('the checks the REST routes make', () => {
    it('closes 4403 TERMINAL_NOT_LINKED for a screen that was never linked to the cloud', async () => {
      db.prepare(`UPDATE device SET cloud_device_id = NULL WHERE id = 'kds-1'`).run();
      const s = await open();
      const closing = new Promise<{ code: number; reason: string }>((resolve) =>
        s.ws.on('close', (code, reason) => resolve({ code, reason: reason.toString() }))
      );
      expect(await closing).toEqual({ code: 4403, reason: 'TERMINAL_NOT_LINKED' });
      expect(cloudHits).toBe(0);
    });

    it('closes 4403 TERMINAL_PENDING for a screen approved offline that no heartbeat has linked yet', async () => {
      const id = '5b3f0a52-1c7e-4d0a-9a53-2a3d6f0b7e11';
      const credential = generateDeviceCredential();
      db.prepare(
        `INSERT INTO device (id, site_id, name, credential_hash, tenant_id, location_id, status, cloud_device_id, device_type, origin)
         VALUES (?, 'site', 'offline-kds', ?, 'tenant-a', 'loc-a', 'active', NULL, 'kds', 'local')`
      ).run(id, sha256Hex(credential));
      const who = { 'x-device-id': id, 'x-device-credential': credential };
      const s = await open({ ticket: await ticketFor(who) });
      const closing = new Promise<string>((resolve) =>
        s.ws.on('close', (_code, reason) => resolve(reason.toString()))
      );
      expect(await closing).toBe('TERMINAL_PENDING');
    });

    it('closes an open socket once the cloud has revoked this gateway, and sends no board after it', async () => {
      seedItem('i-1', 'o-1', 'queued');
      const s = await open();
      await s.opened;
      subscribe(s.ws);
      await until(() => s.frames.some((f) => f.type === 'board:sync'));
      const before = s.frames.length;

      link.revoked = true;
      s.ws.send(JSON.stringify({ type: 'board:snapshot:request' }));
      expect(await s.closed).toBe(4403);
      expect(s.frames.length).toBe(before);
    });

    it('also closes a revoked screen that was silent: the ping tick checks, not only a push', async () => {
      await restartWith({ maxPerDevice: 2, pingMs: 30 });
      const s = await open();
      await s.opened;
      subscribe(s.ws);
      await until(() => s.frames.some((f) => f.type === 'board:sync'));
      link.revoked = true;
      expect(await s.closed).toBe(4403);
    });

    it('closes 4403 once this screen was unpaired while its socket was open (no more boards)', async () => {
      seedItem('i-1', 'o-1', 'queued');
      const s = await open();
      await s.opened;
      subscribe(s.ws);
      await until(() => s.frames.some((f) => f.type === 'board:sync'));
      const before = s.frames.length;

      // What DELETE /api/pairing/devices/:id does (DevicePairingService.removeDevice).
      db.prepare(
        `UPDATE device SET status = 'revoked', credential_hash = NULL WHERE id = 'kds-1'`
      ).run();
      s.ws.send(JSON.stringify({ type: 'board:snapshot:request' }));
      expect(await s.closed).toBe(4403);
      expect(s.frames.length).toBe(before);
    });

    it('closes an unpaired screen that was silent, on the ping tick', async () => {
      await restartWith({ maxPerDevice: 2, pingMs: 30 });
      const s = await open();
      await s.opened;
      subscribe(s.ws);
      await until(() => s.frames.some((f) => f.type === 'board:sync'));
      db.prepare(
        `UPDATE device SET status = 'revoked', credential_hash = NULL WHERE id = 'kds-1'`
      ).run();
      expect(await s.closed).toBe(4403);
    });

    it('does not open a socket on a revoked gateway in the first place', async () => {
      link.revoked = true;
      const s = await open();
      expect(await s.closed).toBe(4403);
    });
  });

  describe('dead peers', () => {
    it('drops a screen that stops answering pings, so its slot is free again (no 4429 for dead ones)', async () => {
      await restartWith({ maxPerDevice: 2, pingMs: 40 });
      // Two screens whose network is gone: the TCP connection stays up, nothing answers a ping.
      const dead = [await open(), await open()];
      await Promise.all(dead.map((d) => d.opened));
      for (const d of dead) d.ws.pause();

      // While they hold both slots a new screen is refused with 4429; once the gateway has
      // dropped them (no pong within a ping interval) it gets in. Poll, do not sleep a guess.
      let admitted = false;
      for (let attempt = 0; attempt < 40 && !admitted; attempt++) {
        const fresh = await open();
        // The upgrade succeeds even for a refused screen (it is closed 4429 right after), so only a
        // board decides.
        await fresh.opened;
        subscribe(fresh.ws);
        const outcome = await Promise.race([
          until(() => fresh.frames.some((f) => f.type === 'board:sync')).then(
            () => 'board' as const,
            // Timing out here is the losing branch of the race, not a failure of its own.
            () => 0
          ),
          fresh.closed,
        ]);
        if (outcome === 'board') {
          admitted = true;
        } else {
          expect(outcome).toBe(4429);
          await new Promise((r) => setTimeout(r, 50));
        }
      }
      expect(admitted).toBe(true);
    });

    it('keeps a screen that answers pings', async () => {
      await restartWith({ maxPerDevice: 2, pingMs: 40 });
      const s = await open();
      await s.opened;
      subscribe(s.ws);
      await new Promise((r) => setTimeout(r, 250));
      expect(s.ws.readyState).toBe(WebSocket.OPEN);
    });
  });

  describe('the origin list', () => {
    it('accepts a hostname from GATEWAY_HOSTNAMES written with spaces and capitals', async () => {
      await restartWith({ maxPerDevice: 2, allowedHostnames: [' Kuhinja.Lokal ', ' '] });
      const s = await open({
        headers: { host: 'kuhinja.lokal', origin: 'http://kuhinja.lokal' },
      });
      await s.opened;
      subscribe(s.ws);
      await until(() => s.frames.some((f) => f.type === 'board:sync'));
    });
  });

  describe('under the real hard lock (the ticket route sits behind it, as in main.ts)', () => {
    it('a plain expiry still hands out a ticket, and the socket works with licenceLock expired', async () => {
      enforceHardLock = true;
      licence = { isLocked: true, reasonCode: 'ENTITLEMENT_EXPIRED', plainExpiry: true };
      const res = await app.inject({
        method: 'POST',
        url: '/api/ws-ticket',
        headers: { host: LAN_HOST, ...screen },
      });
      expect(res.statusCode).toBe(200);
      const s = await open({ ticket: res.json().ticket });
      await s.opened;
      subscribe(s.ws);
      await until(() => s.frames.some((f) => f.type === 'board:sync'));
      expect(s.frames[0]!.payload.licenceLock).toBe('expired');
    });

    it("a blocked licence answers the ticket request with 423 and the kitchen gate's body", async () => {
      enforceHardLock = true;
      licence = { isLocked: true, reasonCode: 'ENTITLEMENT_SUSPENDED', plainExpiry: false };
      const res = await app.inject({
        method: 'POST',
        url: '/api/ws-ticket',
        headers: { host: LAN_HOST, ...screen },
      });
      expect(res.statusCode).toBe(423);
      expect(res.json().ticket).toBeUndefined();
      expect(res.json().code).toBeDefined();
    });
  });

  describe('another tenant', () => {
    it("never sees the first tenant's orders, even with the same location id, and is not woken by them", async () => {
      seedItem('i-1', 'o-1', 'queued'); // tenant-a, loc-a
      const other = pair('kds-b', 'kds', 'tenant-b', 'loc-a');
      const a = await open();
      const b = await open({ ticket: await ticketFor(other) });
      await Promise.all([a.opened, b.opened]);
      subscribe(a.ws);
      subscribe(b.ws);
      await until(
        () =>
          a.frames.some((f) => f.type === 'board:sync') &&
          b.frames.some((f) => f.type === 'board:sync')
      );
      const ids = (frames: Frame[]) =>
        frames
          .find((f) => f.type === 'board:sync')!
          .payload.orders.map((o: { id?: string; orderId?: string }) => o.id ?? o.orderId);
      expect(ids(a.frames)).toContain('o-1');
      expect(ids(b.frames)).not.toContain('o-1');

      // A change in tenant-a's kitchen wakes tenant-a's screen only.
      db.prepare(`UPDATE local_kds_items SET local_revision = local_revision + 1`).run();
      await until(() => a.frames.some((f) => f.type === 'order:updated'));
      await new Promise((r) => setTimeout(r, 80));
      expect(b.frames.some((f) => f.type === 'order:updated')).toBe(false);
    });

    it("a screen of another tenant cannot subscribe to the first tenant's location", async () => {
      const other = pair('kds-b', 'kds', 'tenant-b', 'loc-b');
      const b = await open({ ticket: await ticketFor(other) });
      await b.opened;
      subscribe(b.ws, 'loc-a');
      expect(await b.closed).toBe(4403);
    });
  });
});
