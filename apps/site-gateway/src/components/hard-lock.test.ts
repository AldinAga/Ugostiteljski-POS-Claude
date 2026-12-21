import type { FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Config } from '../config/index.js';
import { createGateway } from '../core/gateway.js';
import { cleanPathname, HardLockManager } from './hard-lock.js';

/**
 * The hard lock must decide from the method and the path, never from anything the client claims.
 * These run on the real gateway instance (createGateway) and its routing via inject, so what the
 * lock sees is what a route would see.
 */
const silent = { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} } as any;

/** A locked gateway with the lock hook and a recording handler on every route the tests use. */
async function lockedGateway(config: Partial<Config>, reached: string[]): Promise<FastifyInstance> {
  const lock = new HardLockManager(config as Config, {} as any, silent);
  vi.spyOn(lock, 'getHardLockState').mockResolvedValue({
    isLocked: true,
    reason: 'zaključano',
    reasonCode: 'ENTITLEMENT_EXPIRED',
    allowlistedActions: [],
  });
  const app = createGateway(config as Config, silent);
  app.addHook('onRequest', async (request, reply) => {
    await lock.hardLockMiddleware(request as any, reply as any);
  });
  // Same wiring as main.ts: onRequest for the route table, preHandler for what needs the body.
  app.addHook('preHandler', async (request, reply) => {
    await lock.hardLockPreHandler(request as any, reply as any);
  });
  const record = (name: string) => async () => {
    reached.push(name);
    return { ok: true };
  };
  app.post('/fiscal/invoices', record('issue'));
  app.post('/fiscal/invoices/:id/refund', record('refund'));
  app.post('/fiscal/invoices/:id/copy', record('copy'));
  app.post('/api/pairing/adopt', record('adopt'));
  app.post('/api/pairing/requests', record('pairing'));
  app.post('/api/pairing/requests/:id/approve-local', record('approve-local'));
  app.delete('/api/pairing/devices/:id', record('delete-device'));
  app.patch('/api/pairing/devices/:id', record('patch-device'));
  app.post('/api/pairing/brand-new', record('brand-new-pairing'));
  app.get('/pairing/x', record('get-pairing-x'));
  app.post('/pairing/x', record('post-pairing-x'));
  app.delete('/pairing/devices/:id', record('delete-device-bare'));
  app.patch('/pairing/devices/:id', record('patch-device-bare'));
  app.post('/hard-lock/refresh', record('hard-lock-bare'));
  app.post('/api/hard-lock/refresh', record('hard-lock'));
  app.post('/api/hard-lock/brand-new', record('brand-new-hard-lock'));
  app.post('/api/entitlement/refresh', record('entitlement'));
  app.post('/api/entitlement/module/:id', record('entitlement-module'));
  app.post('/api/cloud-link', record('cloud-link'));
  app.post('/orders', record('create-order'));
  app.post('/orders/:id/items', record('add-item'));
  app.post('/orders/:id/items/:itemId/void', record('void-item'));
  app.post('/orders/:id/payments', record('pay'));
  app.post('/orders/:id/payments/:pid/void', record('void-payment'));
  app.post('/print/jobs', record('print'));
  app.post('/print/jobs/:id/reprint', record('reprint'));
  app.post('/print/reprint', record('reprint-alias'));
  // The cloud proxy is one wildcard route, so routeOptions.url says nothing about the call.
  app.route({ method: ['POST', 'PATCH'], url: '/api/backend/*', handler: record('backend') });
  await app.ready();
  return app;
}

describe('hard lock: bypass attempts', () => {
  let app: FastifyInstance;
  let reached: string[];

  beforeEach(async () => {
    reached = [];
    app = await lockedGateway({}, reached);
  });

  afterEach(async () => {
    await app.close();
    vi.restoreAllMocks();
  });

  const lockedWrites = [
    ['/fiscal/invoices/doc-1/refund'],
    ['/fiscal/invoices/doc-1/copy'],
    ['/fiscal/invoices/profiles'],
    ['/fiscal/profiles'],
  ];

  it.each(lockedWrites)('X-Action: close_order does not unlock POST %s', async (url) => {
    for (const action of ['close_order', 'print_receipt', 'login']) {
      const res = await app.inject({ method: 'POST', url, headers: { 'x-action': action } });
      expect(res.statusCode).toBe(423);
    }
    expect(reached).toEqual([]);
  });

  it.each([
    { documentType: 'kitchen_ticket', payload: 'AA==' },
    { documentType: 'kitchen_ticket', action: 'print_receipt' },
    { documentType: ['receipt'] },
    { documentType: 'Receipt' },
    {},
  ])('POST /print/jobs prints receipts only while locked: body %j', async (body) => {
    const res = await app.inject({ method: 'POST', url: '/print/jobs', payload: body });
    expect(res.statusCode).toBe(423);
    expect(res.json().message).toMatch(/samo račun/);
    expect(reached).toEqual([]);
  });

  it('POST /print/jobs without a body is refused too', async () => {
    const res = await app.inject({ method: 'POST', url: '/print/jobs' });
    expect(res.statusCode).toBe(423);
    expect(reached).toEqual([]);
  });

  it('a receipt print passes while locked', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/print/jobs',
      payload: { documentType: 'receipt', documentId: 'o-1' },
    });
    expect(res.statusCode).toBe(200);
    expect(reached).toEqual(['print']);
  });

  it.each([
    ['POST', '/print/jobs/j-1/reprint'],
    ['POST', '/print/reprint'],
  ])('a reprint stays locked (the stored job type is unknown here): %s %s', async (m, url) => {
    const res = await app.inject({
      method: m as 'POST',
      url,
      payload: { documentType: 'receipt', jobId: 'j-1' },
    });
    expect(res.statusCode).toBe(423);
    expect(reached).toEqual([]);
  });

  it.each([
    ['/api/backend/employees/verify-pin', 'backend'],
    ['/api/backend/auth/login', 'backend'],
    ['/api/backend/auth/logout', 'backend'],
  ])('the cashier PIN login and logout pass while locked: POST %s', async (url, name) => {
    const res = await app.inject({ method: 'POST', url });
    expect(res.statusCode).toBe(200);
    expect(reached).toEqual([name]);
  });

  it.each([
    '/api/backend/auth/gateway-assertion',
    '/api/backend/auth/approval-assertion',
    '/api/backend/employees',
    '/api/backend/auth/login/discover',
  ])('other proxied auth writes stay locked: POST %s', async (url) => {
    const res = await app.inject({ method: 'POST', url });
    expect(res.statusCode).toBe(423);
    expect(reached).toEqual([]);
  });

  // The path-ending [^/]+ of an allow-listed route would accept '..', so it is the dot-segment
  // rule in cleanPathname that must refuse these. light-my-request resolves dot segments before
  // the server sees them, but a raw socket does not: feed the raw URL to the middleware.
  it.each([
    '/orders/../payments',
    '/orders/./payments',
    '/api/backend/orders/../close',
    '/api/backend/orders/./close',
  ])('a raw dot-segment path never reaches an allow-listed route: POST %s', async (url) => {
    const lock = new HardLockManager({} as Config, {} as any, silent);
    vi.spyOn(lock, 'getHardLockState').mockResolvedValue({ isLocked: true } as any);
    const reply = { code: vi.fn(() => ({ send: vi.fn() })) };
    await lock.hardLockMiddleware({ method: 'POST', url } as any, reply as any);
    expect(reply.code).toHaveBeenCalledWith(423);
  });

  it.each([
    '/fiscal/invoices/doc-1/refund?x=/pairing',
    '/fiscal/invoices/doc-1/refund?x=/fiscal/invoices',
    '/fiscal/invoices/doc-1/copy?x=/hard-lock',
    '/fiscal/invoices/doc-1/copy?x=/entitlement/refresh',
    '/fiscal/invoices/doc-1/refund?next=/api/cloud-link',
    '/fiscal/invoices/doc-1/refund#/pairing',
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
    ['/api/pairing/adopt', 'adopt'],
    ['/api/pairing/requests', 'pairing'],
    ['/api/pairing/requests/r-1/approve-local', 'approve-local'],
    ['/api/hard-lock/refresh', 'hard-lock'],
    ['/hard-lock/refresh', 'hard-lock-bare'],
    ['/api/entitlement/refresh', 'entitlement'],
    ['/api/cloud-link', 'cloud-link'],
    ['/api/cloud-link?retry=1', 'cloud-link'],
  ])('the real exempt route POST %s still passes while locked', async (url, name) => {
    const res = await app.inject({ method: 'POST', url });
    expect(res.statusCode).toBe(200);
    expect(reached).toEqual([name]);
  });

  it.each([
    ['DELETE', '/api/pairing/devices/d-1'],
    ['PATCH', '/api/pairing/devices/d-1'],
    ['DELETE', '/pairing/devices/d-1'],
    ['PATCH', '/pairing/devices/d-1'],
    // A new route under an exempt prefix is not exempt until it is listed.
    ['POST', '/api/pairing/brand-new'],
    ['POST', '/api/hard-lock/brand-new'],
    ['POST', '/pairing/x'],
    ['POST', '/api/entitlement/module/m-1'],
    // Path parameters never match an exact route ('#' never reaches a server; see cleanPathname).
    ['POST', '/api/pairing/requests;x=1'],
  ])('%s %s is locked: only exact method+path pairs are exempt', async (method, url) => {
    const res = await app.inject({ method: method as 'POST', url });
    expect(res.statusCode).toBe(423);
    expect(reached).toEqual([]);
  });

  it('negative control: a GET under the pairing prefix is a read and is not locked', async () => {
    const res = await app.inject({ method: 'GET', url: '/pairing/x' });
    expect(res.statusCode).toBe(200);
    expect(reached).toEqual(['get-pairing-x']);
  });

  it.each([
    ['POST', '/orders/o-1/payments'],
    ['POST', '/api/backend/orders/o-1/close'],
  ])('finishing an open bill passes while locked: %s %s', async (method, url) => {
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

describe('hard lock: fiscal issue while locked', () => {
  let app: FastifyInstance;
  let reached: string[];
  beforeEach(async () => {
    reached = [];
    app = await lockedGateway({}, reached);
  });
  afterEach(async () => {
    await app.close();
    vi.restoreAllMocks();
  });

  it('the exact pair POST /fiscal/invoices passes', async () => {
    const res = await app.inject({ method: 'POST', url: '/fiscal/invoices' });
    expect(res.statusCode).toBe(200);
    expect(reached).toEqual(['issue']);
  });

  it.each([
    ['POST', '/fiscal/invoices/x/refund'],
    ['POST', '/fiscal/invoices/x/copy'],
    ['POST', '/fiscal/invoices/profiles'],
    ['POST', '/fiscal/profiles'],
    ['POST', '/fiscal/invoices/'],
    ['PUT', '/fiscal/invoices'],
    ['DELETE', '/fiscal/invoices'],
    ['PATCH', '/fiscal/invoices'],
    ['POST', '/Fiscal/invoices'],
    ['DELETE', '/api/pairing/devices/x'],
    ['PATCH', '/api/pairing/devices/x'],
  ])('%s %s stays locked', async (method, url) => {
    const res = await app.inject({
      method: method as 'POST',
      url,
      headers: { 'x-action': 'close_order' },
    });
    expect(res.statusCode).toBe(423);
    expect(reached).toEqual([]);
  });

  it('GET /fiscal/invoices is a read, not subject to the lock', async () => {
    // The route table only registers POST for this path, so a 404 here proves the lock let it by.
    const res = await app.inject({ method: 'GET', url: '/fiscal/invoices' });
    expect(res.statusCode).not.toBe(423);
  });

  it('create_fiscal is not a default action, and a config without close_order locks the issue', async () => {
    const lock = new HardLockManager({} as Config, {} as any, silent);
    expect(lock.isActionAllowed('create_fiscal')).toBe(false);
    const reached2: string[] = [];
    const app2 = await lockedGateway({ ENTITLEMENT_HARD_LOCK_ACTIONS: 'print_receipt' }, reached2);
    expect((await app2.inject({ method: 'POST', url: '/fiscal/invoices' })).statusCode).toBe(423);
    await app2.close();
  });
});

describe('hard lock: allow-list by route', () => {
  afterEach(() => vi.restoreAllMocks());

  it('no ENTITLEMENT_HARD_LOCK_ACTIONS value can unlock a resource prefix', async () => {
    // Actions a resource-derived name could produce for these routes, plus the real ones.
    const reached: string[] = [];
    const app = await lockedGateway(
      {
        ENTITLEMENT_HARD_LOCK_ACTIONS:
          'create_orders,update_orders,delete_orders,create_backend,create_api,update_api,create_pairing,create_print,create_fiscal',
      },
      reached
    );
    for (const [method, url] of [
      ['POST', '/orders'],
      ['POST', '/orders/o-1/items'],
      ['POST', '/orders/o-1/items/i-1/void'],
      ['POST', '/orders/o-1/payments/p-1/void'],
      ['POST', '/api/backend/orders'],
      ['PATCH', '/api/backend/orders/o-1/status'],
      ['POST', '/fiscal/invoices'],
    ] as const) {
      const res = await app.inject({ method, url });
      expect(res.statusCode, `${method} ${url}`).toBe(423);
    }
    expect(reached).toEqual([]);
    await app.close();
  });

  it('a mapped route follows the configured list: dropping close_order locks the payment', async () => {
    const reached: string[] = [];
    const app = await lockedGateway({ ENTITLEMENT_HARD_LOCK_ACTIONS: 'print_receipt' }, reached);
    expect((await app.inject({ method: 'POST', url: '/orders/o-1/payments' })).statusCode).toBe(
      423
    );
    const print = await app.inject({
      method: 'POST',
      url: '/print/jobs',
      payload: { documentType: 'receipt' },
    });
    expect(print.statusCode).toBe(200);
    await app.close();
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
    expect(cleanPathname('/api/pairing/requests;x=1')).toBeNull();
    expect(cleanPathname('/api/pairing/requests#x')).toBeNull();
    expect(cleanPathname('/a?x=1;2#3')).toBe('/a');
    expect(cleanPathname('pairing')).toBeNull();
    expect(cleanPathname('/a/.hidden')).toBe('/a/.hidden');
  });
});
