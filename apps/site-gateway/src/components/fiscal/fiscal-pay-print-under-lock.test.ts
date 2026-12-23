import Database from 'better-sqlite3';
import Fastify from 'fastify';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Config } from '../../config/index.js';
import { EmployeeAssertionVerifier } from '../../core/employee-assertion.js';
import { runMigrations } from '../../database/migrate.js';
import { makeKeyPair } from '../../test-support/employee-assertion.js';
import { HardLockManager, hardLockAllowlist, installHardLock } from '../hard-lock.js';
import type { HardLockDeps, HardLockState } from '../hard-lock.js';
import { fiscalLockState } from './fiscal-lock-wiring.js';
import { registerFiscalRoutes } from './fiscal-routes.js';
import { FiscalizationService } from './fiscalization.service.js';
import type { FiscalizationProvider } from './types.js';

/**
 * The owner's rule, end to end through the real hard-lock hooks and the real fiscal routes: while
 * the licence is suspended or cancelled the till still takes payment for a bill that was already
 * open, issues its fiscal receipt (a lost response may be retried) and prints it again, and
 * nothing new gets through (a new order, a receipt for a bill that did not exist before the lock,
 * a print of a bill that is not paid).
 *
 * What is real here: HardLockManager's onRequest and preHandler stages (installHardLock, as
 * main.ts), the allow-list from the config, FiscalizationService with the lock wired the way
 * fiscalLockState does it, and registerFiscalRoutes. What is stubbed: the handlers of routes that
 * are not under test (payments, orders, print queue) and the licence verdict itself.
 */

const LOCKED_AT = '2026-12-21T09:00:00Z';

const provider: FiscalizationProvider = {
  issueInvoice: async () => ({
    invoiceNumber: 'REAL-1',
    verificationUrl: 'https://example.invalid/v',
    qrCodeBase64: 'qr',
    signature: 'sig',
    taxItems: [],
    invoiceImageBase64: 'img',
    sdcDateTime: '2026-12-21T10:00:00.0000000+01:00',
    totalAmount: 0,
  }),
};

function lockState(
  reasonCode: string,
  plainExpiry: boolean | undefined,
  allowlistedActions: string[]
): HardLockState {
  return {
    isLocked: true,
    reason: 'zaključano',
    reasonCode,
    lockedAt: LOCKED_AT,
    ...(plainExpiry === undefined ? {} : { plainExpiry }),
    allowlistedActions,
  };
}

/** An order the till accepted before the lock (08:00 UTC) with one captured payment. */
function seedPaidOrder(db: Database.Database, id: string, createdAt = '2026-12-21 08:00:00'): void {
  db.prepare(
    `INSERT INTO local_orders (id, tenant_id, location_id, business_date, local_sequence, created_at)
     VALUES (?, 't', 'l', '2026-12-21', 1, ?)`
  ).run(id, createdAt);
  db.prepare(
    `INSERT INTO local_order_items (id, local_order_id, product_name, quantity, unit_price_minor, line_total_minor)
     VALUES (?, ?, 'Kafa', 1, 100, 100)`
  ).run(`item-${id}`, id);
  db.prepare(
    `INSERT INTO local_payments (id, local_order_id, tenant_id, location_id, amount_minor, status)
     VALUES (?, ?, 't', 'l', 100, 'captured')`
  ).run(`pay-${id}`, id);
}

const fiscalBody = (orderId: string) => ({
  orderId,
  totalAmountMinor: 100,
  items: [{ name: 'Kafa', taxLabel: 'Đ', totalAmountMinor: 100, unitPriceMinor: 100, quantity: 1 }],
  payments: [{ amountMinor: 100, paymentType: 'Cash' as const }],
});

const printBody = (orderId: string) => ({
  documentType: 'receipt',
  documentId: orderId,
  printerId: 'printer-1',
  payload: Buffer.from('racun').toString('base64'),
});

async function build(state: (allowlist: string[]) => HardLockState, actions?: string) {
  const db = new Database(':memory:');
  runMigrations(db);
  const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } as any;
  const config = { ENTITLEMENT_HARD_LOCK_ACTIONS: actions } as Config;
  const allowlist = hardLockAllowlist(config);
  const manager = new HardLockManager(
    config,
    {
      // The two lookups the print stage uses; both are the gateway's own data in production.
      isPaidOrder: (_scope, orderId) =>
        (
          db
            .prepare(
              `SELECT COUNT(*) AS c FROM local_payments WHERE local_order_id = ? AND status = 'captured'`
            )
            .get(orderId) as { c: number }
        ).c > 0,
      isLocationPrinter: (_scope, printerId) => printerId === 'printer-1',
      // licence and clock are never read here: the lock state itself is mocked below.
    } satisfies Partial<HardLockDeps> as unknown as HardLockDeps,
    logger
  );
  vi.spyOn(manager, 'getHardLockState').mockResolvedValue(state(allowlist));

  const service = new FiscalizationService(db, logger, {
    provider,
    baseBackoffMs: 0,
    lockState: fiscalLockState(manager),
    lockStateRequired: true,
  });
  service.upsertProfile({
    id: 'p-1',
    tenant_id: 't',
    location_id: 'l',
    provider: 'mock',
    base_url: null,
    api_key_ref: null,
    pfr_type: 'LPFR',
    business_name: null,
    tin: null,
    active: 1,
    fiscal_compliance_mode: 'optional',
  });

  const app = Fastify();
  app.addHook('onRequest', async (request) => {
    (request as any).tenantId = 't';
    (request as any).locationId = 'l';
  });
  installHardLock(app, manager);
  // Stub handlers for what is not under test: reaching them means the lock let the request in.
  app.post('/orders', async () => ({ created: true }));
  app.post('/orders/:id/payments', async () => ({ paid: true }));
  app.post('/print/jobs', async () => ({ job: { id: 'job-1' } }));
  registerFiscalRoutes(
    app,
    service,
    logger,
    new EmployeeAssertionVerifier({
      publicKey: makeKeyPair().publicKey,
      now: () => new Date(),
      logger,
      observeIssuedAt: () => {},
    })
  );
  await app.ready();
  const docCount = () =>
    (db.prepare('SELECT COUNT(*) AS c FROM fiscal_documents').get() as { c: number }).c;
  return { app, db, docCount };
}

const LOCKS: Array<[string, string, boolean | undefined]> = [
  ['suspended', 'ENTITLEMENT_SUSPENDED', undefined],
  ['cancelled', 'ENTITLEMENT_EXPIRED', false],
  ['a revoked installation', 'INSTALLATION_REVOKED', undefined],
];

describe('a blocked licence still lets an open bill be paid, fiscalized and reprinted', () => {
  let closeApp: (() => Promise<void>) | undefined;
  afterEach(async () => {
    await closeApp?.();
    closeApp = undefined;
    vi.restoreAllMocks();
  });

  it.each(LOCKS)(
    '%s: pays, issues (and re-issues idempotently), prints, reprints',
    async (_n, code, plain) => {
      const { app, db, docCount } = await build((allow) => lockState(code, plain, allow));
      closeApp = () => app.close();
      seedPaidOrder(db, 'o-open');

      const pay = await app.inject({ method: 'POST', url: '/orders/o-open/payments', payload: {} });
      expect(pay.statusCode).toBe(200);

      const first = await app.inject({
        method: 'POST',
        url: '/fiscal/invoices',
        payload: fiscalBody('o-open'),
      });
      expect(first.statusCode).toBe(201);
      expect(docCount()).toBe(1);

      // The response was lost and the till asks again: the same document, never a second one.
      const again = await app.inject({
        method: 'POST',
        url: '/fiscal/invoices',
        payload: fiscalBody('o-open'),
      });
      expect(again.statusCode).toBe(201);
      expect(again.json().document.id).toBe(first.json().document.id);
      expect(docCount()).toBe(1);

      for (let i = 0; i < 2; i++) {
        const print = await app.inject({
          method: 'POST',
          url: '/print/jobs',
          payload: printBody('o-open'),
        });
        expect(print.statusCode).toBe(200);
      }
    }
  );

  it.each(LOCKS)('%s: nothing new gets through', async (_n, code, plain) => {
    const { app, db, docCount } = await build((allow) => lockState(code, plain, allow));
    closeApp = () => app.close();
    // A bill created after the lock began, a bill that never existed, and one that is not paid.
    seedPaidOrder(db, 'o-after', '2026-12-21 09:30:00');
    db.prepare(
      `INSERT INTO local_orders (id, tenant_id, location_id, business_date, local_sequence, created_at)
       VALUES ('o-unpaid', 't', 'l', '2026-12-21', 2, '2026-12-21 08:00:00')`
    ).run();

    const created = await app.inject({ method: 'POST', url: '/orders', payload: {} });
    expect(created.statusCode).toBe(423);

    for (const orderId of ['o-after', 'does-not-exist', 'o-unpaid']) {
      const res = await app.inject({
        method: 'POST',
        url: '/fiscal/invoices',
        payload: fiscalBody(orderId),
      });
      expect(res.statusCode, orderId).toBe(423);
      // The service's own verdict: nothing was issued and nothing will be.
      expect(res.json()).toMatchObject({ error: 'Locked', requestedAction: 'create_fiscal' });
    }
    expect(docCount()).toBe(0);

    const printUnpaid = await app.inject({
      method: 'POST',
      url: '/print/jobs',
      payload: printBody('o-unpaid'),
    });
    expect(printUnpaid.statusCode).toBe(423);
  });

  // An operator list that leaves out close_order switches payment off, and with it the receipt:
  // the lock answers 423 BEFORE FiscalizationService can return a document that already exists.
  // The body is the lock's own (requestedAction close_order), which is how a till tells it from
  // the service's verdict above (create_fiscal) and must not read it as "nothing was issued".
  it('without close_order on the list even an existing receipt is refused, by the lock and not the service', async () => {
    const { app, db, docCount } = await build(
      (allow) => lockState('ENTITLEMENT_SUSPENDED', undefined, allow),
      'print_receipt,login,logout,refresh_entitlement'
    );
    closeApp = () => app.close();
    seedPaidOrder(db, 'o-open');

    const pay = await app.inject({ method: 'POST', url: '/orders/o-open/payments', payload: {} });
    expect(pay.statusCode).toBe(423);
    const res = await app.inject({
      method: 'POST',
      url: '/fiscal/invoices',
      payload: fiscalBody('o-open'),
    });
    expect(res.statusCode).toBe(423);
    expect(res.json()).toMatchObject({ error: 'Locked', requestedAction: 'close_order' });
    expect(res.json().requestedAction).not.toBe('create_fiscal');
    expect(docCount()).toBe(0);
  });
});
