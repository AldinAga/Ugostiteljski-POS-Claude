import Fastify, { type FastifyInstance } from 'fastify';
import Database from 'better-sqlite3';
import websocketPlugin from '@fastify/websocket';
import { WebSocket } from 'ws';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { runMigrations } from '../database/migrate.js';
import {
  DeviceAuthService,
  registerDeviceAuth,
  generateDeviceCredential,
  sha256Hex,
} from '../core/device-auth.js';
import { setupWebSocket } from './websocket.js';

/**
 * Real-socket security test for the L-3 finding: `pairing:generate` / `pairing:verify` used to
 * be a second, unprotected implementation of api/routes.ts's HTTP pairing endpoints, reachable
 * over this WebSocket by any already-authenticated device -- with neither the admin-token gate
 * nor PairingAttemptLimiter that make the HTTP route safe. Fixed by removing the WS handling
 * entirely (see websocket.ts's doc comment on handleWebSocketMessage). This test proves the
 * removal against a REAL `fastify.listen()` socket and a REAL `ws` client -- not a unit test of
 * the switch statement, which would not have caught a hook/route wiring regression.
 */

const ADMIN_TOKEN = 'operator-bootstrap-token-abc123';

function makeLogger() {
  return { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} } as any;
}

function makeDb(): Database.Database {
  const db = new Database(':memory:');
  db.pragma('foreign_keys = ON');
  runMigrations(db);
  return db;
}

/** Inserts a paired device as DevicePairingService stores one: only the credential digest. */
function pairDevice(db: Database.Database, id: string): { id: string; credential: string } {
  const credential = generateDeviceCredential();
  db.prepare(
    `INSERT INTO device (id, site_id, name, credential_hash, tenant_id, location_id, status)
     VALUES (?, 'site-test', ?, ?, 'tenant-a', 'loc-a', 'active')`
  ).run(id, id, sha256Hex(credential));
  return { id, credential };
}

interface Harness {
  db: Database.Database;
  app: FastifyInstance;
  url: string;
  devicePairingSpy: {
    generatePairingCode: ReturnType<typeof vi.fn>;
    verifyPairingCode: ReturnType<typeof vi.fn>;
  };
}

async function buildHarness(): Promise<Harness> {
  const db = makeDb();
  const logger = makeLogger();

  const app = Fastify();
  registerDeviceAuth(app, new DeviceAuthService(db, logger), logger, {
    adminToken: ADMIN_TOKEN,
  });
  await app.register(websocketPlugin, { options: { maxPayload: 1048576 } });

  const devicePairingSpy = {
    generatePairingCode: vi.fn(),
    verifyPairingCode: vi.fn(),
  };
  // setupWebSocket's current signature takes no devicePairing argument at all -- passing it
  // (cast) here would be a compile error, which is itself part of the proof that the dead
  // plumbing is gone, not just unreachable at runtime.
  setupWebSocket(app, logger);

  await app.listen({ port: 0, host: '127.0.0.1' });
  const address = app.server.address();
  if (!address || typeof address === 'string') throw new Error('expected a TCP address');
  const url = `ws://127.0.0.1:${address.port}/ws`;

  return { db, app, url, devicePairingSpy };
}

/**
 * A live socket paired with a queue of every message it has received so far. The server can
 * (and does, on connect) send a frame before the test gets around to `await`ing its way to a
 * `.once('message', ...)` listener -- attaching the listener AFTER 'open' resolves is a real
 * race, so every message is captured into `queue` from the moment the socket is constructed,
 * and `next()` drains that queue instead of racing a fresh listener against the wire.
 */
interface QueuedSocket {
  socket: WebSocket;
  next(): Promise<any>;
}

function connect(url: string, headers: Record<string, string>): Promise<QueuedSocket> {
  return new Promise((resolve, reject) => {
    const socket = new WebSocket(url, { headers });
    const queue: any[] = [];
    const waiters: Array<(value: any) => void> = [];

    socket.on('message', (data) => {
      const parsed = JSON.parse(data.toString());
      const waiter = waiters.shift();
      if (waiter) waiter(parsed);
      else queue.push(parsed);
    });

    const next = (): Promise<any> => {
      if (queue.length > 0) return Promise.resolve(queue.shift());
      return new Promise((res) => waiters.push(res));
    };

    socket.once('open', () => resolve({ socket, next }));
    socket.once('error', reject);
    socket.once('unexpected-response', (_req, res) => {
      reject(new Error(`unexpected-response ${res.statusCode}`));
    });
  });
}

describe('WebSocket pairing message types are gone (L-3)', () => {
  let h: Harness;
  let device: { id: string; credential: string };

  beforeEach(async () => {
    h = await buildHarness();
    device = pairDevice(h.db, 'dev-pos-1');
  });

  afterEach(async () => {
    await h.app.close();
    h.db.close();
  });

  // "An unauthenticated caller cannot even open the socket" is already proven by
  // inbound-auth.test.ts's PROTECTED_ROUTES (`GET /ws` -> 401 via fastify.inject()). Not
  // repeated here over a real socket: a 401-rejected upgrade leaves a raw, hijacked socket that
  // neither @fastify/websocket's own preClose nor Fastify's forceCloseConnections reliably
  // tears down in this test harness, which is a real quirk of testing upgrade rejection with a
  // live TCP client -- not something this security fix needs a second, flakier proof of.

  it("treats 'pairing:generate' as an unknown message type, not a pairing-code mint", async () => {
    const { socket, next } = await connect(h.url, {
      'x-device-id': device.id,
      'x-device-credential': device.credential,
    });
    await next(); // the 'connected' ack

    socket.send(JSON.stringify({ type: 'pairing:generate', payload: { deviceType: 'pos' } }));
    const reply = await next();

    expect(reply.type).toBe('error');
    expect(reply.error).toContain('Unknown message type');
    // Above all: no code was actually minted via this path.
    expect(
      h.db.prepare('SELECT value FROM local_config WHERE key LIKE ?').all('pairing_code_%')
    ).toHaveLength(0);

    socket.close();
  });

  it("treats 'pairing:verify' as an unknown message type -- no unrate-limited brute force path", async () => {
    const { socket, next } = await connect(h.url, {
      'x-device-id': device.id,
      'x-device-credential': device.credential,
    });
    await next(); // the 'connected' ack

    socket.send(JSON.stringify({ type: 'pairing:verify', payload: { code: '000000' } }));
    const reply = await next();

    expect(reply.type).toBe('error');
    expect(reply.error).toContain('Unknown message type');
    // No new device was paired via this path.
    const count = h.db.prepare('SELECT COUNT(*) AS c FROM device').get() as { c: number };
    expect(count.c).toBe(1); // only the one paired in beforeEach
    socket.close();
  });

  it('ordinary subscribe/ping messages still work (the fix did not break the real protocol)', async () => {
    const { socket, next } = await connect(h.url, {
      'x-device-id': device.id,
      'x-device-credential': device.credential,
    });
    await next(); // the 'connected' ack

    socket.send(JSON.stringify({ type: 'ping' }));
    const pong = await next();
    expect(pong.type).toBe('pong');

    socket.close();
  });
});
