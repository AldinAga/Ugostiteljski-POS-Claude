import Fastify, { type FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Config } from '../config/index.js';
import { cleanPathname, HardLockManager } from './hard-lock.js';

/**
 * The hard lock must decide from the method and the path, never from anything the client claims.
 * These run real Fastify routing (inject), so what the lock sees is what a route would see.
 */
const silent = { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} } as any;

describe('hard lock: bypass attempts', () => {
  let app: FastifyInstance;
  let reached: string[];

  beforeEach(async () => {
    reached = [];
    const lock = new HardLockManager({} as Config, {} as any, silent);
    vi.spyOn(lock, 'getHardLockState').mockResolvedValue({
      isLocked: true,
      reason: 'zaključano',
      reasonCode: 'ENTITLEMENT_EXPIRED',
      allowlistedActions: [],
    });
    app = Fastify();
    app.addHook('onRequest', async (request, reply) => {
      await lock.hardLockMiddleware(request as any, reply as any);
    });
    const record = (name: string) => async () => {
      reached.push(name);
      return { ok: true };
    };
    app.post('/fiscal/invoices', record('issue'));
    app.post('/fiscal/invoices/:id/refund', record('refund'));
    app.post('/fiscal/invoices/:id/copy', record('copy'));
    app.post('/api/pairing/requests', record('pairing'));
    app.post('/api/hard-lock/refresh', record('hard-lock'));
    app.post('/api/entitlement/refresh', record('entitlement'));
    app.post('/api/cloud-link', record('cloud-link'));
    app.post('/orders', record('create-order'));
    app.post('/orders/:id/items', record('add-item'));
    app.post('/orders/:id/items/:itemId/void', record('void-item'));
    app.post('/orders/:id/payments', record('pay'));
    app.post('/orders/:id/payments/:pid/void', record('void-payment'));
    app.post('/print/jobs', record('print'));
    app.post('/print/jobs/:id/reprint', record('reprint'));
    // The cloud proxy is one wildcard route, so routeOptions.url says nothing about the call.
    app.route({ method: ['POST', 'PATCH'], url: '/api/backend/*', handler: record('backend') });
    await app.ready();
  });

  afterEach(async () => {
    await app.close();
    vi.restoreAllMocks();
  });

  const lockedWrites = [
    ['/fiscal/invoices'],
    ['/fiscal/invoices/doc-1/refund'],
    ['/fiscal/invoices/doc-1/copy'],
  ];

  it.each(lockedWrites)('X-Action: close_order does not unlock POST %s', async (url) => {
    for (const action of ['close_order', 'print_receipt', 'login']) {
      const res = await app.inject({ method: 'POST', url, headers: { 'x-action': action } });
      expect(res.statusCode).toBe(423);
    }
    expect(reached).toEqual([]);
  });

  it('a body "action" field does not unlock a business write either', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/fiscal/invoices',
      payload: { action: 'close_order' },
    });
    expect(res.statusCode).toBe(423);
    expect(reached).toEqual([]);
  });

  it.each([
    '/fiscal/invoices?x=/pairing',
    '/fiscal/invoices?x=/hard-lock',
    '/fiscal/invoices?x=/entitlement/refresh',
    '/fiscal/invoices?next=/api/cloud-link',
    '/fiscal/invoices#/pairing',
  ])('a path-like query string does not exempt POST %s', async (url) => {
    const res = await app.inject({ method: 'POST', url });
    expect(res.statusCode).toBe(423);
    expect(reached).toEqual([]);
  });

  it.each(['//api/pairing/requests', '/api//pairing/requests', '/api/%70airing/requests'])(
    'an ambiguous path is never exempt: POST %s',
    async (url) => {
      const res = await app.inject({ method: 'POST', url });
      expect(res.statusCode).toBe(423);
      expect(reached).toEqual([]);
    }
  );

  // light-my-request resolves dot segments before the server sees them, but a raw socket does
  // not, so the middleware is fed the raw URL directly.
  it.each([
    '/fiscal/invoices/../pairing',
    '/fiscal/invoices/../../api/pairing/requests',
    '/api/pairing/../fiscal/invoices',
    '/api/pairing/./requests',
    '/fiscal/invoices/..%2fpairing',
  ])('a raw dot-segment path is never exempt: %s', async (url) => {
    const lock = new HardLockManager({} as Config, {} as any, silent);
    vi.spyOn(lock, 'getHardLockState').mockResolvedValue({ isLocked: true } as any);
    const reply = { code: vi.fn(() => ({ send: vi.fn() })) };
    await lock.hardLockMiddleware({ method: 'POST', url } as any, reply as any);
    expect(reply.code).toHaveBeenCalledWith(423);
  });

  it('substring lookalikes of exempt routes stay locked', async () => {
    for (const url of ['/fiscal/pairing', '/fiscal/hard-lock/x', '/api/cloud-linkage']) {
      const res = await app.inject({ method: 'POST', url });
      expect(res.statusCode).toBe(423);
    }
  });

  it.each([
    ['/api/pairing/requests', 'pairing'],
    ['/api/hard-lock/refresh', 'hard-lock'],
    ['/api/entitlement/refresh', 'entitlement'],
    ['/api/cloud-link', 'cloud-link'],
    ['/api/cloud-link?retry=1', 'cloud-link'],
  ])('the real exempt route POST %s still passes while locked', async (url, name) => {
    const res = await app.inject({ method: 'POST', url });
    expect(res.statusCode).toBe(200);
    expect(reached).toEqual([name]);
  });

  it.each([
    ['POST', '/orders/o-1/payments'],
    ['POST', '/print/jobs'],
    ['POST', '/print/jobs/j-1/reprint'],
    ['POST', '/api/backend/orders/o-1/close'],
  ])('finishing or printing an open bill passes while locked: %s %s', async (method, url) => {
    const res = await app.inject({ method: method as 'POST', url });
    expect(res.statusCode).toBe(200);
    expect(reached).toHaveLength(1);
  });

  it.each([
    ['POST', '/orders'],
    ['POST', '/orders/o-1/items'],
    ['POST', '/orders/o-1/items/i-1/void'],
    ['POST', '/orders/o-1/payments/p-1/void'],
    ['POST', '/api/backend/orders'],
    ['POST', '/api/backend/orders/o-1/items'],
    ['PATCH', '/api/backend/orders/o-1/status'],
    ['POST', '/api/backend/orders/o-1/force-close'],
    ['POST', '/api/backend/orders/o-1/close/extra'],
    ['POST', '/api/backend/payments/p-1/void'],
    ['PATCH', '/api/backend/orders/o-1/close'],
  ])('new orders, item changes and other writes stay locked: %s %s', async (method, url) => {
    const res = await app.inject({ method: method as 'POST', url });
    expect(res.statusCode).toBe(423);
    expect(reached).toEqual([]);
  });

  it.each([
    ['POST', '/orders', { 'x-action': 'close_order' }],
    ['POST', '/orders/o-1/items', { 'x-action': 'print_receipt' }],
    ['POST', '/api/backend/orders', { 'x-action': 'close_order' }],
    ['POST', '/api/backend/orders?next=/api/backend/orders/o-1/close', {}],
    ['POST', '/orders?x=/orders/o-1/payments', {}],
    ['POST', '/api/backend/orders/o-1/items?close', {}],
  ])('header or query tricks open nothing: %s %s', async (method, url, headers) => {
    const res = await app.inject({ method: method as 'POST', url, headers });
    expect(res.statusCode).toBe(423);
    expect(reached).toEqual([]);
  });

  it('reads stay allowed while locked', async () => {
    const res = await app.inject({ method: 'GET', url: '/fiscal/invoices' });
    expect(res.statusCode).not.toBe(423);
  });
});

describe('hard lock: allow-list by route', () => {
  it('a business route whose derived action is allow-listed still works while locked', async () => {
    // The allow-list names actions; a write is let through only when ITS ROUTE derives to one.
    const lock = new HardLockManager(
      { ENTITLEMENT_HARD_LOCK_ACTIONS: 'create_orders,close_order' } as Config,
      {} as any,
      silent
    );
    vi.spyOn(lock, 'getHardLockState').mockResolvedValue({ isLocked: true } as any);
    const send = vi.fn();
    const reply = { code: vi.fn(() => ({ send })) };
    await lock.hardLockMiddleware(
      { method: 'POST', url: '/api/orders', routeOptions: { url: '/api/orders' } } as any,
      reply as any
    );
    expect(reply.code).not.toHaveBeenCalled();
    await lock.hardLockMiddleware(
      { method: 'POST', url: '/api/payments', routeOptions: { url: '/api/payments' } } as any,
      reply as any
    );
    expect(reply.code).toHaveBeenCalledWith(423);
  });

  it('close_order stays on the allow-list by default', () => {
    const lock = new HardLockManager({} as Config, {} as any, silent);
    expect(lock.isActionAllowed('close_order')).toBe(true);
    expect(lock.isActionAllowed('print-receipt')).toBe(true);
    expect(lock.isActionAllowed('create_fiscal')).toBe(false);
  });
});

describe('cleanPathname', () => {
  it('drops the query and fragment and rejects ambiguous paths', () => {
    expect(cleanPathname('/api/pairing/requests?x=/a/../b')).toBe('/api/pairing/requests');
    expect(cleanPathname('/a/..')).toBeNull();
    expect(cleanPathname('/a/b/..?x')).toBeNull();
    expect(cleanPathname('/a//b')).toBeNull();
    expect(cleanPathname('/a\\b')).toBeNull();
    expect(cleanPathname('/a%2Fb')).toBeNull();
    expect(cleanPathname('pairing')).toBeNull();
    expect(cleanPathname('/a/.hidden')).toBe('/a/.hidden');
  });
});
