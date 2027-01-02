import { readFileSync } from 'node:fs';
import type { FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DEFAULT_HARD_LOCK_ACTIONS, type Config } from '../config/index.js';
import { createGateway } from '../core/gateway.js';
import Database from 'better-sqlite3';
import { runMigrations } from '../database/migrate.js';
import {
  cleanPathname,
  hardLockAllowlist,
  HardLockManager,
  installHardLock,
  locationPrinterLookup,
  paidOrderLookup,
  openOrderLookup,
} from './hard-lock.js';

/**
 * The hard lock must decide from the method and the path, never from anything the client claims.
 * These run on the real gateway instance (createGateway) and its routing via inject, so what the
 * lock sees is what a route would see.
 */
const silent = { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} } as any;

/** A locked gateway with the lock hook and a recording handler on every route the tests use. */
/** Paid bills by id -> "tenant/location" they belong to (what main.ts reads from local_orders). */
const PAID_ORDERS: Record<string, string> = {
  'o-paid': 't1/l1',
  'o-paid-elsewhere': 't1/l2',
  'o-paid-other-tenant': 't2/l1',
};
const isPaidOrder = (scope: { tenantId: string; locationId: string }, id: string) =>
  PAID_ORDERS[id] === `${scope.tenantId}/${scope.locationId}`;

/** Open bills by id -> "tenant/location" they belong to (a pre-bill is printed for one of these). */
const OPEN_ORDERS: Record<string, string> = {
  'o-open': 't1/l1',
  'o-open-2': 't1/l1',
  'o-open-elsewhere': 't1/l2',
  'o-open-other-tenant': 't2/l1',
};
const isOpenOrder = (scope: { tenantId: string; locationId: string }, id: string) =>
  OPEN_ORDERS[id] === `${scope.tenantId}/${scope.locationId}`;

/** Active printers by id -> the location they belong to. */
const PRINTERS: Record<string, string> = { 'p-ok': 'l1', 'p-other-location': 'l2' };
const isLocationPrinter = (scope: { locationId: string }, id: string) =>
  PRINTERS[id] === scope.locationId;

/** A receipt request that is allowed while locked. */
const RECEIPT = {
  documentType: 'receipt',
  documentId: 'o-paid',
  printerId: 'p-ok',
  payload: 'AA==',
};

function routesFor(app: FastifyInstance, reached: string[]): void {
  const record = (name: string) => async () => {
    reached.push(name);
    return { ok: true };
  };
  app.post('/orders/:id/adopt', record('adopt-order'));
  app.post('/fiscal/invoices', record('issue'));
  app.post('/fiscal/invoices/:id/refund', record('refund'));
  app.post('/fiscal/invoices/:id/copy', record('copy'));
  app.post('/fiscal/invoices/:id/resend', record('resend'));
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
  app.patch('/api/backend/kds/items/:id/bump', record('kds-bump'));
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
}

/** The device-auth stand-in: sets the scope the real onRequest device hook sets before the lock. */
function authenticateAs(app: FastifyInstance, tenantId: string, locationId: string): void {
  app.addHook('onRequest', async (request) => {
    (request as any).tenantId = tenantId;
    (request as any).locationId = locationId;
  });
}

async function lockedGateway(config: Partial<Config>, reached: string[]): Promise<FastifyInstance> {
  const lock = new HardLockManager(
    config as Config,
    { isPaidOrder, isOpenOrder, isLocationPrinter } as any,
    silent
  );
  vi.spyOn(lock, 'getHardLockState').mockResolvedValue({
    isLocked: true,
    reason: 'zaključano',
    reasonCode: 'ENTITLEMENT_EXPIRED',
    // A plain expiry: reads stay open (a blocked licence is tested in hard-lock-blocked-reads.test.ts).
    plainExpiry: true,
    allowlistedActions: [],
  });
  const app = createGateway(config as Config, silent);
  authenticateAs(app, 't1', 'l1');
  // The very function main.ts calls, so the hooks under test are the production ones.
  installHardLock(app, lock);
  routesFor(app, reached);
  await app.ready();
  return app;
}

const PREBILL_FOR_LIMIT = {
  documentType: 'prebill',
  documentId: 'o-open:pb:m1x2y3',
  printerId: 'p-ok',
  payload: 'AA==',
};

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

  // POST /fiscal/invoices is not here: it passes the door on purpose and FiscalizationService.issue
  // decides (see the test below and fiscal-issue-under-lock.test.ts).
  const lockedWrites = [
    ['/fiscal/invoices/doc-1/refund'],
    ['/fiscal/invoices/doc-1/copy'],
    // A person resending a given-up receipt is a new action, so it waits for the unlock like a
    // storno; the queue itself keeps draining (fiscal-queue-under-lock.test.ts).
    ['/fiscal/invoices/doc-1/resend'],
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
    // A client-supplied type proves nothing: the paid bill's id with another type is refused,
    { documentType: 'kitchen_ticket', documentId: 'o-paid', printerId: 'kitchen' },
    { ...RECEIPT, documentType: ['receipt'] },
    { ...RECEIPT, documentType: 'Receipt' },
    // and a receipt for a document that is no paid bill of this till's location is refused.
    { documentType: 'receipt', documentId: 'made-up', printerId: 'kitchen', payload: 'AA==' },
    { ...RECEIPT, documentId: 'o-paid-elsewhere' },
    { ...RECEIPT, documentId: 'o-paid-other-tenant' },
    { ...RECEIPT, documentId: ['o-paid'] },
    { ...RECEIPT, documentId: '' },
    { documentType: 'receipt' },
    {},
    // the receipt of a paid bill, but the request is not receipt-shaped or goes somewhere odd:
    { ...RECEIPT, printerId: 'p-other-location' },
    { ...RECEIPT, printerId: 'unknown-printer' },
    { ...RECEIPT, printerId: ['p-ok'] },
    { ...RECEIPT, printerId: undefined },
    { ...RECEIPT, payload: undefined },
    { ...RECEIPT, payload: ['AA=='] },
    { ...RECEIPT, payload: 'A'.repeat(64 * 1024 + 1) },
  ])(
    'POST /print/jobs prints the receipt of a paid bill only while locked: body %j',
    async (body) => {
      const res = await app.inject({ method: 'POST', url: '/print/jobs', payload: body });
      expect(res.statusCode).toBe(423);
      expect(res.json().message).toMatch(/samo račun/);
      expect(reached).toEqual([]);
    }
  );

  // A guest asks for the pre-bill before paying, so it must still print from a locked till; it is
  // no fiscal document. Only the bill's own scope and state decide, never the client's label.
  describe('pre-bill while locked', () => {
    // The till names a pre-bill "<orderId>:pb:<base-36 time>" (apps/pos-web/src/services/print.ts).
    const PREBILL = { ...RECEIPT, documentType: 'prebill', documentId: 'o-open:pb:m1x2y3' };

    it('prints the pre-bill of an open bill of this location', async () => {
      const res = await app.inject({ method: 'POST', url: '/print/jobs', payload: PREBILL });
      expect(res.statusCode).toBe(200);
      expect(reached).toEqual(['print']);
    });

    it.each([
      ['a paid bill', { documentId: 'o-paid:pb:m1x2y3' }],
      ['an unknown bill', { documentId: 'made-up:pb:m1x2y3' }],
      ['an open bill of another location', { documentId: 'o-open-elsewhere:pb:m1x2y3' }],
      ['an open bill of another tenant', { documentId: 'o-open-other-tenant:pb:m1x2y3' }],
      // Only an id of exactly the till's shape names a bill.
      ['a bare bill id without the suffix', { documentId: 'o-open' }],
      ['an empty suffix', { documentId: 'o-open:pb:' }],
      ['a suffix with capitals', { documentId: 'o-open:pb:ABC' }],
      ['no bill before the suffix', { documentId: ':pb:m1' }],
      ['a printer of another location', { printerId: 'p-other-location' }],
      ['a payload over the pre-bill limit', { payload: 'A'.repeat(16 * 1024 + 1) }],
      ['a receipt label on an open bill', { documentType: 'receipt' }],
    ])('refuses it for %s', async (_name, override) => {
      const res = await app.inject({
        method: 'POST',
        url: '/print/jobs',
        payload: { ...PREBILL, ...override },
      });
      expect(res.statusCode).toBe(423);
      expect(reached).toEqual([]);
    });
  });

  describe('pre-bill rate limit while locked', () => {
    const FIVE = { ...RECEIPT, documentType: 'prebill' };
    const send = (app: FastifyInstance, documentId: string) =>
      app.inject({ method: 'POST', url: '/print/jobs', payload: { ...FIVE, documentId } });

    it('lets a bill have five a minute, then refuses the sixth, bill by bill', async () => {
      for (let i = 0; i < 5; i++) {
        expect((await send(app, `o-open:pb:m${i}`)).statusCode).toBe(200);
      }
      expect((await send(app, 'o-open:pb:m9')).statusCode).toBe(423);
      // Another bill has its own allowance.
      expect((await send(app, 'o-open-2:pb:m1')).statusCode).toBe(200);
      expect(reached).toHaveLength(6);
    });

    it('forgets a bill after the minute', async () => {
      let now = 0;
      const lock = new HardLockManager(
        {} as Config,
        { isOpenOrder, isLocationPrinter, monotonicMs: () => now } as any,
        silent
      );
      vi.spyOn(lock, 'getHardLockState').mockResolvedValue({
        isLocked: true,
        reason: 'zaključano',
        reasonCode: 'ENTITLEMENT_EXPIRED',
        plainExpiry: true,
        allowlistedActions: [],
      });
      const request = {
        method: 'POST',
        url: '/print/jobs',
        body: PREBILL_FOR_LIMIT,
        tenantId: 't1',
        locationId: 'l1',
      };
      let refusals = 0;
      const reply = { code: () => ({ send: () => void refusals++ }) };
      for (let i = 0; i < 5; i++) await lock.hardLockPreHandler(request, reply);
      await lock.hardLockPreHandler(request, reply);
      expect(refusals).toBe(1);
      now = 61_000;
      await lock.hardLockPreHandler(request, reply);
      expect(refusals).toBe(1);
    });
  });

  it('POST /print/jobs without a body is refused too', async () => {
    const res = await app.inject({ method: 'POST', url: '/print/jobs' });
    expect(res.statusCode).toBe(423);
    expect(reached).toEqual([]);
  });

  it('the receipt of a paid bill of this location passes while locked', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/print/jobs',
      payload: RECEIPT,
    });
    expect(res.statusCode).toBe(200);
    expect(reached).toEqual(['print']);
  });

  it('a tenant or location in the body does not widen the device scope', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/print/jobs',
      payload: {
        ...RECEIPT,
        documentId: 'o-paid-other-tenant',
        tenantId: 't2',
        locationId: 'l1',
      },
    });
    expect(res.statusCode).toBe(423);
    expect(reached).toEqual([]);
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

  it('the manager assertion (storno door) can be fetched while locked', async () => {
    const res = await app.inject({ method: 'POST', url: '/api/backend/auth/gateway-assertion' });
    expect(res.statusCode).toBe(200);
    expect(reached).toEqual(['backend']);
  });

  it('an open QR bill can be adopted while locked, a new order cannot', async () => {
    const adopt = await app.inject({ method: 'POST', url: '/orders/o-qr/adopt' });
    expect(adopt.statusCode).toBe(200);
    expect(reached).toEqual(['adopt-order']);
    const create = await app.inject({ method: 'POST', url: '/orders' });
    expect(create.statusCode).toBe(423);
    expect(reached).toEqual(['adopt-order']);
  });

  it.each([
    '/orders/o-qr/adopt/extra',
    '/orders/adopt',
    '/api/orders/o-qr/adopt',
    '/api/backend/orders/o-qr/adopt',
    '/api/backend/auth/gateway-assertion/extra',
    '/api/backend/auth/gateway-assertions',
  ])('only the exact adopt and assertion paths are exempt: POST %s', async (url) => {
    const res = await app.inject({ method: 'POST', url });
    expect(res.statusCode).toBe(423);
    expect(reached).toEqual([]);
  });

  it.each([
    '/api/backend/auth/approval-assertion',
    '/api/backend/employees',
    '/api/backend/auth/login/discover',
  ])('other proxied auth writes stay locked: POST %s', async (url) => {
    const res = await app.inject({ method: 'POST', url });
    expect(res.statusCode).toBe(423);
    expect(reached).toEqual([]);
  });

  // The [^/]+ of an allow-listed or exempt route accepts '..', '.', '%2e%2e', 'a;b' and 'a\\b',
  // so each URL below MATCHES a rule's regex on its own; only the cleanPathname check in the
  // lock refuses it. Delete that check and every case here is let through. light-my-request
  // resolves dot segments before the server sees them, a raw socket does not: feed the raw URL
  // to the middleware.
  it.each([
    '/orders/../payments',
    '/orders/./payments',
    '/orders/../adopt',
    '/orders/%2e%2e/payments',
    '/orders/a;b/payments',
    '/orders/a\\b/adopt',
    '/api/pairing/requests/../approve-local',
    '/api/pairing/requests/%2e%2e/approve-local',
    '/api/pairing/requests/a;b/approve-local',
  ])('a raw ambiguous path never reaches an allow-listed route: POST %s', async (url) => {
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

  it('approve-local mints a terminal, so it is refused while locked', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/api/pairing/requests/r-1/approve-local',
    });
    expect(res.statusCode).toBe(423);
    expect(res.json()).toMatchObject({
      message: 'Novi uređaj ne može da se odobri dok je licenca zaključana.',
    });
    expect(reached).toEqual([]);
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

  it('paying an open bill passes while locked', async () => {
    const res = await app.inject({ method: 'POST', url: '/orders/o-1/payments' });
    expect(res.statusCode).toBe(200);
    expect(reached).toEqual(['pay']);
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
    // The till never calls cloud-api's close (it pays through the gateway), so it is not exempt.
    ['POST', '/api/backend/orders/o-1/close'],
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

  // POST /fiscal/invoices is not in this table: the door cannot read the body, so it passes and
  // FiscalizationService.issue refuses an invented or post-lock order (fiscal-issue-under-lock.test.ts
  // and the end-to-end test in licence-manager.test.ts).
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

  it('create_fiscal is not a default action and opens nothing by itself', async () => {
    const lock = new HardLockManager({} as Config, {} as any, silent);
    expect(lock.isActionAllowed('create_fiscal')).toBe(false);
    const reached2: string[] = [];
    // Without close_order the exact-route entry for POST /fiscal/invoices is shut, whatever else is listed.
    const app2 = await lockedGateway({ ENTITLEMENT_HARD_LOCK_ACTIONS: 'create_fiscal' }, reached2);
    expect((await app2.inject({ method: 'POST', url: '/fiscal/invoices' })).statusCode).toBe(423);
    expect(reached2).toEqual([]);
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
    ] as const) {
      const res = await app.inject({ method, url });
      expect(res.statusCode, `${method} ${url}`).toBe(423);
    }
    expect(reached).toEqual([]);
    await app.close();
  });

  it('POST /fiscal/invoices passes the door only while close_order is configured', async () => {
    const open = await lockedGateway({}, []);
    // 200 here means the handler ran; what it then does is FiscalizationService.issue's decision.
    expect((await open.inject({ method: 'POST', url: '/fiscal/invoices' })).statusCode).toBe(200);
    // The header cannot widen it, and refund / copy next to it stay shut.
    expect(
      (
        await open.inject({
          method: 'POST',
          url: '/fiscal/invoices/doc-1/refund',
          headers: { 'x-action': 'close_order' },
        })
      ).statusCode
    ).toBe(423);
    await open.close();

    const closed = await lockedGateway({ ENTITLEMENT_HARD_LOCK_ACTIONS: 'print_receipt' }, []);
    expect((await closed.inject({ method: 'POST', url: '/fiscal/invoices' })).statusCode).toBe(423);
    await closed.close();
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
      payload: RECEIPT,
    });
    expect(print.statusCode).toBe(200);
    await app.close();
  });

  describe('kds_bump (the kitchen finishing an existing item after a real expiry)', () => {
    const bumpUrl = '/api/backend/kds/items/i-1/bump';

    it('is in the default list, and the config default is that same list (they cannot drift)', () => {
      // What env-schema puts into a real config when the variable is not set.
      const fromConfig = { ENTITLEMENT_HARD_LOCK_ACTIONS: DEFAULT_HARD_LOCK_ACTIONS };
      expect(hardLockAllowlist(fromConfig)).toContain('kds_bump');
      expect(hardLockAllowlist({})).toEqual(hardLockAllowlist(fromConfig));
    });

    it('passes the door with the production default, as the config really hands it over', async () => {
      const reached: string[] = [];
      const app = await lockedGateway(
        { ENTITLEMENT_HARD_LOCK_ACTIONS: DEFAULT_HARD_LOCK_ACTIONS },
        reached
      );
      expect((await app.inject({ method: 'PATCH', url: bumpUrl })).statusCode).toBe(200);
      expect(reached).toEqual(['kds-bump']);
      await app.close();
    });

    it('an EXPLICIT list without kds_bump is never widened: 423, on purpose', async () => {
      const reached: string[] = [];
      const app = await lockedGateway(
        {
          ENTITLEMENT_HARD_LOCK_ACTIONS:
            'close_order,print_receipt,login,logout,refresh_entitlement,subscription_status,health',
        },
        reached
      );
      expect((await app.inject({ method: 'PATCH', url: bumpUrl })).statusCode).toBe(423);
      expect(reached).toEqual([]);
      await app.close();
    });
  });

  it('close_order stays on the allow-list by default', () => {
    const lock = new HardLockManager({} as Config, {} as any, silent);
    expect(lock.isActionAllowed('close_order')).toBe(true);
    expect(lock.isActionAllowed('print-receipt')).toBe(true);
    expect(lock.isActionAllowed('create_fiscal')).toBe(false);
  });
});

describe('hard lock: fail closed and wiring', () => {
  afterEach(() => vi.restoreAllMocks());

  const clock = { isRollbackSuspected: () => false, getLastTrustedTime: () => null };

  async function gatewayWith(licence: { evaluate: () => never }, reached: string[]) {
    const lock = new HardLockManager(
      {} as Config,
      { licence, clock, isPaidOrder, isLocationPrinter },
      silent
    );
    const app = createGateway({} as Config, silent);
    authenticateAs(app, 't1', 'l1');
    installHardLock(app, lock);
    routesFor(app, reached);
    await app.ready();
    return app;
  }

  const boom = {
    evaluate: (): never => {
      throw new Error('licence store unreadable');
    },
  };

  it.each([
    ['POST', '/orders'],
    ['POST', '/orders/o-1/payments'],
    ['POST', '/print/jobs'],
    ['POST', '/api/backend/auth/login'],
  ])(
    'a licence evaluation that throws refuses the request, never lets it through: %s %s',
    async (method, url) => {
      const reached: string[] = [];
      const app = await gatewayWith(boom, reached);
      const res = await app.inject({
        method: method as 'POST',
        url,
        payload: RECEIPT,
      });
      expect(res.statusCode).toBeGreaterThanOrEqual(400);
      expect(reached).toEqual([]);
      await app.close();
    }
  );

  it('negative control: the same gateway with a valid licence lets a new order through', async () => {
    const reached: string[] = [];
    const valid = {
      evaluate: () => ({ activated: true, state: 'VALID' }) as never,
    };
    const app = await gatewayWith(valid, reached);
    const res = await app.inject({ method: 'POST', url: '/orders' });
    expect(res.statusCode).toBe(200);
    expect(reached).toEqual(['create-order']);
    await app.close();
  });

  it('a locked gateway with no paid-bill lookup prints nothing (fail closed)', async () => {
    const reached: string[] = [];
    const lock = new HardLockManager({} as Config, {} as any, silent);
    vi.spyOn(lock, 'getHardLockState').mockResolvedValue({ isLocked: true } as any);
    const app = createGateway({} as Config, silent);
    authenticateAs(app, 't1', 'l1');
    installHardLock(app, lock);
    routesFor(app, reached);
    await app.ready();
    const res = await app.inject({
      method: 'POST',
      url: '/print/jobs',
      payload: RECEIPT,
    });
    expect(res.statusCode).toBe(423);
    expect(reached).toEqual([]);
    await app.close();
  });

  it('a locked gateway with no printer lookup prints nothing either (fail closed)', async () => {
    const reached: string[] = [];
    const lock = new HardLockManager({} as Config, { isPaidOrder } as any, silent);
    vi.spyOn(lock, 'getHardLockState').mockResolvedValue({ isLocked: true } as any);
    const app = createGateway({} as Config, silent);
    authenticateAs(app, 't1', 'l1');
    installHardLock(app, lock);
    routesFor(app, reached);
    await app.ready();
    const res = await app.inject({ method: 'POST', url: '/print/jobs', payload: RECEIPT });
    expect(res.statusCode).toBe(423);
    expect(reached).toEqual([]);
    await app.close();
  });

  // main.ts is not importable without starting the whole gateway, so the wiring is pinned in its
  // source: the one function that installs both hook stages is called, after device auth has set
  // the tenant the print check reads, and the hooks are not registered by hand any more.
  it('main.ts installs the hard lock through installHardLock, after device auth', () => {
    const main = readFileSync(new URL('../main.ts', import.meta.url), 'utf8');
    const install = main.search(/installHardLock\(\s*gateway\s*,\s*hardLockManager\s*\)/);
    expect(install).toBeGreaterThan(-1);
    expect(install).toBeGreaterThan(main.indexOf('registerDeviceAuth('));
    expect(main).not.toMatch(/hardLockMiddleware|hardLockPreHandler/);
    // Without the paid-bill lookup a locked gateway prints nothing at all.
    expect(main).toMatch(/isPaidOrder:\s*paidOrderLookup\(db\)/);
    expect(main).toMatch(/isOpenOrder:\s*openOrderLookup\(db\)/);
    expect(main).toMatch(/isLocationPrinter:\s*locationPrinterLookup\(db\)/);
    // The timer itself is tested by running it (hard-lock-locked-at.test.ts); this only pins that
    // main.ts starts it and stops it at shutdown.
    expect(main).toMatch(/const stopLockTimer = startLockTimer\(hardLockManager\)/);
    expect(main).toMatch(/run:\s*\(\)\s*=>\s*stopLockTimer\(\)/);
  });
});

describe('paidOrderLookup (what a locked gateway may print a receipt for)', () => {
  let db: Database.Database;
  beforeEach(() => {
    db = new Database(':memory:');
    runMigrations(db);
    const add = db.prepare(
      `INSERT INTO local_orders (id, tenant_id, location_id, business_date, local_sequence, closed_at)
       VALUES (?, ?, ?, '2026-12-01', ?, ?)`
    );
    add.run('o-paid', 't1', 'l1', 1, '2026-12-01T10:00:00Z');
    add.run('o-open', 't1', 'l1', 2, null);
    add.run('o-paid-l2', 't1', 'l2', 3, '2026-12-01T10:00:00Z');
    add.run('o-paid-t2', 't2', 'l1', 4, '2026-12-01T10:00:00Z');
    // A bill stored with no location (a gateway configured without LOCATION_ID).
    add.run('o-paid-noloc', 't1', '', 5, '2026-12-01T10:00:00Z');
    // ...and one with no tenant: an empty tenant id on the device must not reach it.
    add.run('o-paid-notenant', '', 'l1', 6, '2026-12-01T10:00:00Z');
  });
  afterEach(() => db.close());

  it.each([
    ['t1', 'l1', 'o-paid', true],
    ['t1', 'l1', 'o-open', false],
    ['t1', 'l1', 'o-paid-l2', false],
    ['t1', 'l1', 'o-paid-t2', false],
    ['t1', 'l1', 'made-up', false],
    // A device with no location matches no bill (it must not reach every location's bills).
    ['t1', '', 'o-paid', false],
    ['t1', '', 'o-paid-l2', false],
    ['t1', '', 'o-paid-noloc', false],
    ['', 'l1', 'o-paid', false],
    ['', 'l1', 'o-paid-notenant', false],
  ])('tenant %j location %j order %j -> %s', (tenantId, locationId, orderId, expected) => {
    expect(paidOrderLookup(db)({ tenantId, locationId }, orderId)).toBe(expected);
  });
});

describe('openOrderLookup (what a locked gateway may print a pre-bill for)', () => {
  let db: Database.Database;
  beforeEach(() => {
    db = new Database(':memory:');
    runMigrations(db);
    const add = db.prepare(
      `INSERT INTO local_orders (id, tenant_id, location_id, business_date, local_sequence, closed_at)
       VALUES (?, ?, ?, '2026-12-01', ?, ?)`
    );
    add.run('o-open', 't1', 'l1', 1, null);
    add.run('o-paid', 't1', 'l1', 2, '2026-12-01T10:00:00Z');
    add.run('o-open-l2', 't1', 'l2', 3, null);
    add.run('o-open-t2', 't2', 'l1', 4, null);
    add.run('o-open-noloc', 't1', '', 5, null);
  });
  afterEach(() => db.close());

  it.each([
    ['t1', 'l1', 'o-open', true],
    ['t1', 'l1', 'o-paid', false],
    ['t1', 'l1', 'o-open-l2', false],
    ['t1', 'l1', 'o-open-t2', false],
    ['t1', 'l1', 'made-up', false],
    ['t1', '', 'o-open-noloc', false],
    ['', 'l1', 'o-open', false],
  ])('tenant %j location %j order %j -> %s', (tenantId, locationId, orderId, expected) => {
    expect(openOrderLookup(db)({ tenantId, locationId }, orderId)).toBe(expected);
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

describe('locationPrinterLookup (which printer a locked gateway may send a receipt to)', () => {
  let db: Database.Database;
  beforeEach(() => {
    db = new Database(':memory:');
    runMigrations(db);
    const add = db.prepare(
      `INSERT INTO printers (id, name, location_id, connection_type, connection_target, paper_width, is_default, active)
       VALUES (?, 'p', ?, 'tcp', '10.0.0.5:9100', 80, 0, ?)`
    );
    add.run('p-ok', 'l1', 1);
    add.run('p-off', 'l1', 0);
    add.run('p-l2', 'l2', 1);
    add.run('p-noloc', '', 1);
  });
  afterEach(() => db.close());

  it.each([
    ['l1', 'p-ok', true],
    ['l1', 'p-off', false], // inactive
    ['l1', 'p-l2', false], // another location
    ['l1', 'made-up', false],
    ['', 'p-noloc', false], // a device with no location reaches no printer
    ['', 'p-ok', false],
  ])('location %j printer %j -> %s', (locationId, printerId, expected) => {
    expect(locationPrinterLookup(db)({ locationId }, printerId)).toBe(expected);
  });
});
