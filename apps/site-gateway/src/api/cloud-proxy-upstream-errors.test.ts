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
import {
  DEFAULT_CLOUD_READ_TIMEOUT_MS,
  DEFAULT_CLOUD_WRITE_TIMEOUT_MS,
  registerCloudProxy,
  upstreamFailureStatus,
} from './cloud-proxy.js';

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

  /** Runs against the proxy scope, before the forward, so a test can make the forward fail with a given error. */
  let failBeforeForward: Error | undefined;
  /** The method and timeout the proxy passed to reply-from, one entry per forwarded call. */
  let forwarded: Array<{ method: string; timeout: number | undefined }>;

  async function boot(
    cloudApiUrl: string,
    timeouts: { cloudReadTimeoutMs?: number; cloudWriteTimeoutMs?: number } = {}
  ) {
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
    app.addHook('preHandler', async (request, reply) => {
      if (failBeforeForward) throw failBeforeForward;
      // Records what the proxy hands to reply-from for this call, then forwards as usual.
      const realFrom = (reply as any).from.bind(reply);
      (reply as any).from = (url: string, opts: { timeout?: number }) => {
        forwarded.push({ method: request.method, timeout: opts?.timeout });
        return realFrom(url, opts);
      };
    });
    await registerCloudProxy(app, {
      cloudApiUrl,
      deviceId: 'gateway-1',
      deviceCredential: 'gateway-secret',
      ...timeouts,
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
    failBeforeForward = undefined;
    forwarded = [];
  });

  afterEach(async () => {
    await app?.close();
    for (const close of closers) await close();
    db.close();
  });

  // A GET carries no body, so a transport failure reaches reply-from's own onError and not Fastify's
  // error handler: the other of the two paths the 502/503/504 mapping has to cover.
  const getOrders = async () => {
    const res = await fetch(`${gatewayOrigin}/api/backend/orders`, {
      headers: { origin: gatewayOrigin, ...till },
    });
    const body = await res.text();
    return { statusCode: res.status, body, json: () => JSON.parse(body) };
  };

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
  it('GET, connection refused: 503 from the onError path, never 500', async () => {
    await boot(await refusedUrl());
    const res = await getOrders();
    expect(res.statusCode).toBe(503);
    expect(res.json()).toMatchObject({ error: { code: 'CLOUD_UNREACHABLE' } });
  });

  it('GET, socket reset: 502 from the onError path, never 500', async () => {
    const server = http.createServer((req) => req.socket.destroy());
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    closers.push(async () => {
      server.closeAllConnections();
      await new Promise<void>((r) => server.close(() => r()));
    });
    await boot(`http://127.0.0.1:${(server.address() as AddressInfo).port}`);
    const res = await getOrders();
    expect(res.statusCode).toBe(502);
    expect(res.json()).toMatchObject({ error: { code: 'CLOUD_UNREACHABLE' } });
  });

  it('GET, the cloud answers 500 itself: passes through, not turned into 503', async () => {
    const server = http.createServer((req, res) => {
      res.statusCode = 500;
      res.setHeader('content-type', 'application/json');
      res.end('{"statusCode":500,"message":"cloud bug"}');
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    closers.push(async () => {
      server.closeAllConnections();
      await new Promise<void>((r) => server.close(() => r()));
    });
    await boot(`http://127.0.0.1:${(server.address() as AddressInfo).port}`);
    const res = await getOrders();
    expect(res.statusCode).toBe(500);
    expect(res.json()).toEqual({ statusCode: 500, message: 'cloud bug' });
  });

  // The 504 branch, per error code. The real hanging cloud is tested further down with a short
  // timeout; here each code undici can raise is injected in the proxy scope, the same error handler
  // that answers a transport error on a request with a body.
  it.each([
    'UND_ERR_HEADERS_TIMEOUT',
    'UND_ERR_BODY_TIMEOUT',
    'UND_ERR_CONNECT_TIMEOUT',
    'ETIMEDOUT',
  ])('a %s while forwarding answers 504, not 500 and not 503', async (code) => {
    await boot(await refusedUrl());
    failBeforeForward = Object.assign(new Error('timed out'), { code });
    const res = await verifyPin();
    expect(res.statusCode).toBe(504);
    expect(res.json()).toMatchObject({ error: { code: 'CLOUD_UNREACHABLE' } });
    expect(res.body).not.toContain(code);
  });

  // A cloud that takes the connection and never answers (a stalled upstream, a firewall that drops
  // packets). Without a timeout of the proxy's own the till waited for undici's five minutes. Undici
  // checks its timers about once a second, so a timeout fires up to ~1 s late: the tests leave room.
  async function hangingCloud(answerAfterMs?: number): Promise<string> {
    const sockets = new Set<net.Socket>();
    const server = http.createServer((req, res) => {
      req.resume();
      if (answerAfterMs === undefined) return;
      req.on('end', () =>
        setTimeout(() => {
          if (res.writableEnded || res.destroyed) return;
          res.setHeader('content-type', 'application/json');
          res.end('{"ok":true}');
        }, answerAfterMs)
      );
    });
    server.on('connection', (s) => sockets.add(s));
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    closers.push(async () => {
      for (const s of sockets) s.destroy();
      await new Promise<void>((r) => server.close(() => r()));
    });
    return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  }

  it('GET to a cloud that never answers: 504 CLOUD_UNREACHABLE after the read timeout', async () => {
    await boot(await hangingCloud(), { cloudReadTimeoutMs: 300, cloudWriteTimeoutMs: 5000 });
    const started = Date.now();
    const res = await getOrders();
    expect(res.statusCode).toBe(504);
    expect(res.json()).toMatchObject({ error: { code: 'CLOUD_UNREACHABLE' } });
    expect(Date.now() - started).toBeLessThan(2500);
  });

  it('POST (the PIN login) to a cloud that never answers: 504 after the write timeout', async () => {
    await boot(await hangingCloud(), { cloudReadTimeoutMs: 5000, cloudWriteTimeoutMs: 300 });
    const started = Date.now();
    const res = await verifyPin();
    expect(res.statusCode).toBe(504);
    expect(res.json()).toMatchObject({ error: { code: 'CLOUD_UNREACHABLE' } });
    expect(Date.now() - started).toBeLessThan(2500);
  });

  it('reads and writes keep their own limits: a 2.5 s answer fails a GET (400 ms) and serves a POST (6 s)', async () => {
    await boot(await hangingCloud(2500), { cloudReadTimeoutMs: 400, cloudWriteTimeoutMs: 6000 });
    expect((await getOrders()).statusCode).toBe(504);
    const post = await verifyPin();
    expect(post.statusCode).toBe(200);
    expect(post.json()).toEqual({ ok: true });
  });

  it('an answer inside the limit is passed on untouched', async () => {
    await boot(await hangingCloud(50), { cloudReadTimeoutMs: 1000, cloudWriteTimeoutMs: 1000 });
    expect((await getOrders()).statusCode).toBe(200);
    expect((await verifyPin()).statusCode).toBe(200);
  });

  // The production path: registerCloudProxy gets no timeout options at all. The values are read from
  // what the proxy hands to reply-from, so the test does not wait 20 s for a real timeout. Deleting
  // the `??` fallbacks in registerCloudProxy leaves `undefined` here, which is undici's five minutes.
  it('without options every method is forwarded with the default read or write timeout', async () => {
    await boot(await refusedUrl());
    const call = (method: string) =>
      fetch(`${gatewayOrigin}/api/backend/orders`, {
        method,
        headers: { origin: gatewayOrigin, 'content-type': 'application/json', ...till },
        ...(['GET', 'HEAD'].includes(method) ? {} : { body: '{}' }),
      }).then((r) => r.text());
    const methods = ['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE'];
    for (const method of methods) await call(method);
    expect(forwarded).toEqual([
      { method: 'GET', timeout: DEFAULT_CLOUD_READ_TIMEOUT_MS },
      { method: 'HEAD', timeout: DEFAULT_CLOUD_READ_TIMEOUT_MS },
      { method: 'POST', timeout: DEFAULT_CLOUD_WRITE_TIMEOUT_MS },
      { method: 'PUT', timeout: DEFAULT_CLOUD_WRITE_TIMEOUT_MS },
      { method: 'PATCH', timeout: DEFAULT_CLOUD_WRITE_TIMEOUT_MS },
      { method: 'DELETE', timeout: DEFAULT_CLOUD_WRITE_TIMEOUT_MS },
    ]);
  });

  it('options override the defaults, per direction', async () => {
    await boot(await refusedUrl(), { cloudReadTimeoutMs: 1234, cloudWriteTimeoutMs: 5678 });
    await getOrders();
    await verifyPin();
    expect(forwarded.map((f) => f.timeout)).toEqual([1234, 5678]);
  });

  // The timeout of reply-from is undici's headers and body timeout. After the headers, the body timeout
  // is an idle limit: a cloud that stalls is cut, but by then the 200 is on the wire, so the till gets
  // a cut-off body and not a 504. (A cloud that keeps dripping bytes is never cut by it; the till's own
  // 30 s is the limit there. Not tested: it would take the full client timeout.)
  it('a cloud that sends headers and then stalls is cut off within the limit, as a broken body', async () => {
    const sockets = new Set<net.Socket>();
    const server = http.createServer((req, res) => {
      req.resume();
      res.setHeader('content-type', 'application/json');
      res.setHeader('content-length', '1000');
      res.flushHeaders();
      res.write('{"part":');
    });
    server.on('connection', (s) => sockets.add(s));
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    closers.push(async () => {
      for (const s of sockets) s.destroy();
      await new Promise<void>((r) => server.close(() => r()));
    });
    await boot(`http://127.0.0.1:${(server.address() as AddressInfo).port}`, {
      cloudReadTimeoutMs: 400,
      cloudWriteTimeoutMs: 400,
    });
    const started = Date.now();
    const res = await fetch(`${gatewayOrigin}/api/backend/orders`, {
      headers: { origin: gatewayOrigin, ...till },
      signal: AbortSignal.timeout(6000),
    });
    expect(res.status).toBe(200);
    await expect(res.text()).rejects.toThrow();
    expect(Date.now() - started).toBeLessThan(3500);
  });

  it('the defaults end the wait before the till gives up on its own after 30 s', () => {
    expect(DEFAULT_CLOUD_READ_TIMEOUT_MS).toBeLessThan(30_000);
    expect(DEFAULT_CLOUD_WRITE_TIMEOUT_MS).toBeLessThan(30_000);
    expect(DEFAULT_CLOUD_WRITE_TIMEOUT_MS).toBeGreaterThanOrEqual(DEFAULT_CLOUD_READ_TIMEOUT_MS);
  });

  it('an error of the gateway itself is not dressed up as a cloud outage', async () => {
    await boot(await refusedUrl());
    failBeforeForward = new Error('gateway bug');
    const res = await verifyPin();
    expect(res.statusCode).toBe(500);
    expect(res.body).not.toContain('CLOUD_UNREACHABLE');
  });
});

describe('upstreamFailureStatus', () => {
  const err = (code: string, cause?: string) =>
    Object.assign(new Error('x'), { code }, cause ? { cause: { code: cause } } : {});

  it.each([
    ['UND_ERR_HEADERS_TIMEOUT', 504],
    ['UND_ERR_BODY_TIMEOUT', 504],
    ['UND_ERR_CONNECT_TIMEOUT', 504],
    ['ETIMEDOUT', 504],
    ['FST_REPLY_FROM_GATEWAY_TIMEOUT', 504],
    ['FST_REPLY_FROM_HTTP_REQUEST_TIMEOUT', 504],
    ['ECONNRESET', 502],
    ['UND_ERR_SOCKET', 502],
    ['EPIPE', 502],
    ['ECONNREFUSED', 503],
    ['ENOTFOUND', 503],
    ['EHOSTUNREACH', 503],
    ['ENETUNREACH', 503],
    ['EAI_AGAIN', 503],
  ])('%s is %i', (code, status) => {
    expect(upstreamFailureStatus(err(code))).toBe(status);
  });

  it('reads the code from the cause when the wrapper has another one', () => {
    expect(
      upstreamFailureStatus(err('FST_REPLY_FROM_INTERNAL_SERVER_ERROR', 'UND_ERR_HEADERS_TIMEOUT'))
    ).toBe(504);
    expect(upstreamFailureStatus(err('UND_ERR_UNKNOWN', 'ECONNRESET'))).toBe(502);
  });

  it('anything else, and a value that is no error at all, is 503', () => {
    expect(upstreamFailureStatus(err('SOMETHING_ELSE'))).toBe(503);
    expect(upstreamFailureStatus(null)).toBe(503);
    expect(upstreamFailureStatus('boom')).toBe(503);
  });
});
