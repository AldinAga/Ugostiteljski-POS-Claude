import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import Database from 'better-sqlite3';
import Fastify from 'fastify';
import { describe, expect, it, vi } from 'vitest';
import { registerHealthRoutes } from '../../api/health.js';
import { runMigrations } from '../../database/migrate.js';
import { EmployeeAssertionVerifier } from '../../core/employee-assertion.js';
import { makeKeyPair } from '../../test-support/employee-assertion.js';
import { installHardLock } from '../hard-lock.js';
import { fiscalLockState, fiscalServiceOptions } from './fiscal-lock-wiring.js';
import { registerFiscalRoutes } from './fiscal-routes.js';
import { FiscalizationService, FiscalLockedError } from './fiscalization.service.js';
import { FiscalProviderError, type FiscalizationProvider } from './types.js';

/**
 * The real wiring between the hard lock and fiscalization: the hook that answers 423, the lock
 * state the worker reads, and /health. main.ts calls these exact functions (checked below), so a
 * test that passes here is a test of the production path, not of a copy built for the test.
 */

function makeLogger() {
  return { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } as any;
}

const okProvider: FiscalizationProvider = {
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

function saleInput(orderId: string) {
  return {
    tenantId: 't',
    locationId: 'l',
    orderId,
    totalAmountMinor: 100,
    items: [
      { name: 'Kafa', taxLabel: 'Đ', totalAmountMinor: 100, unitPriceMinor: 100, quantity: 1 },
    ],
    payments: [{ amountMinor: 100, paymentType: 'Cash' as const }],
  };
}

/** An order the till accepted before the lock (opened 08:00 UTC, one captured payment). */
function seedAcceptedOrder(db: Database.Database, id: string): void {
  db.prepare(
    `INSERT INTO local_orders (id, tenant_id, location_id, business_date, local_sequence, created_at)
     VALUES (?, 't', 'l', '2026-12-21', 1, '2026-12-21 08:00:00')`
  ).run(id);
  db.prepare(
    `INSERT INTO local_order_items (id, local_order_id, product_name, quantity, unit_price_minor, line_total_minor)
     VALUES (?, ?, 'Kafa', 1, 100, 100)`
  ).run(`item-${id}`, id);
  db.prepare(
    `INSERT INTO local_payments (id, local_order_id, tenant_id, location_id, amount_minor, status)
     VALUES (?, ?, 't', 'l', 100, 'captured')`
  ).run(`pay-${id}`, id);
}
/** A lock manager that is locked, with the same two methods main.ts hands the helpers. */
function lockedManager(
  state: Promise<{ isLocked: boolean; reasonCode?: string; lockedAt?: string }>
) {
  return {
    hardLockMiddleware: async (request: any, reply: any) => {
      // The real allow-list lets /health through; without it monitoring could not see a locked gateway.
      if (request.url.startsWith('/health')) return;
      reply.code(423).send({ error: 'Locked', reasonCode: 'INSTALLATION_REVOKED' });
    },
    hardLockPreHandler: async () => {},
    getHardLockState: () => state,
    getStatus: async () => ({
      isLocked: true,
      reason: 'x',
      reasonCode: 'INSTALLATION_REVOKED',
      cloudReachable: false,
    }),
  };
}

describe('the hard lock wired to fiscalization', () => {
  async function setup(retryableFirst: boolean) {
    const db = new Database(':memory:');
    runMigrations(db);
    const logger = makeLogger();
    const manager = lockedManager(
      Promise.resolve({
        isLocked: true,
        reasonCode: 'INSTALLATION_REVOKED',
        lockedAt: '2026-12-21T09:00:00Z',
      })
    );
    let failFirst = retryableFirst;
    const provider: FiscalizationProvider = {
      issueInvoice: async (profile, request) => {
        if (failFirst) {
          failFirst = false;
          throw new FiscalProviderError('PFR privremeno nedostupan', true);
        }
        return okProvider.issueInvoice(profile, request);
      },
    };
    const service = new FiscalizationService(db, logger, {
      baseBackoffMs: 0,
      provider,
      lockState: fiscalLockState(manager),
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
    installHardLock(app, manager as any);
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
    registerHealthRoutes(app, {} as any, manager as any, {} as any, service);
    return { db, service, app, manager };
  }

  it('answers 423 to a new fiscal document and writes nothing', async () => {
    const { db, app } = await setup(false);
    const res = await app.inject({ method: 'POST', url: '/fiscal/invoices', payload: {} });
    expect(res.statusCode).toBe(423);
    expect((db.prepare('SELECT COUNT(*) AS c FROM fiscal_documents').get() as any).c).toBe(0);
    await app.close();
    db.close();
  });

  it('/health reports the documents still waiting, and the count falls as they are sent', async () => {
    const { db, service, app } = await setup(true);
    // Accepted before the lock; the first send fails, so it waits, not yet due.
    seedAcceptedOrder(db, 'o-1');
    const doc = await service.issue(saleInput('o-1'));
    expect(doc.status).toBe('failed_retryable');
    db.prepare(`UPDATE fiscal_documents SET next_attempt_at = ? WHERE id = ?`).run(
      new Date(Date.now() + 3_600_000).toISOString(),
      doc.id
    );

    await service.tick();
    await service.lockNoteSettled();
    let health = (await app.inject({ method: 'GET', url: '/health' })).json();
    // Not due yet, so not sent, but still counted as waiting.
    expect(health.fiscalDrain).toMatchObject({
      locked: true,
      reasonCode: 'INSTALLATION_REVOKED',
      waiting: 1,
    });

    db.prepare(`UPDATE fiscal_documents SET next_attempt_at = NULL WHERE id = ?`).run(doc.id);
    await service.tick();
    health = (await app.inject({ method: 'GET', url: '/health' })).json();
    expect(service.getById(doc.id)!.invoice_number).toBe('REAL-1');
    expect(health.fiscalDrain.waiting).toBe(0);
    await app.close();
    db.close();
  });

  it('never delays a send while the lock state is being read', async () => {
    const db = new Database(':memory:');
    runMigrations(db);
    // A cloud that never answers: reading the lock state hangs for good.
    let hang = false;
    let state: Promise<{ isLocked: boolean; reasonCode?: string; lockedAt?: string }> = new Promise(
      () => {}
    );
    let failFirst = true;
    const service = new FiscalizationService(db, makeLogger(), {
      baseBackoffMs: 0,
      lockNoteTimeoutMs: 20,
      lockState: () => (hang ? state : Promise.resolve({ isLocked: false })),
      provider: {
        issueInvoice: async (profile, request) => {
          if (failFirst) {
            failFirst = false;
            throw new FiscalProviderError('PFR privremeno nedostupan', true);
          }
          return okProvider.issueInvoice(profile, request);
        },
      },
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
    const doc = await service.issue(saleInput('o-2'));
    expect(doc.status).toBe('failed_retryable');
    db.prepare(`UPDATE fiscal_documents SET next_attempt_at = NULL WHERE id = ?`).run(doc.id);
    hang = true;
    // Would never return if the worker waited for the lock state before sending.
    await service.tick();
    expect(service.getById(doc.id)!.invoice_number).toBe('REAL-1');

    // The hung read is given up, not kept for ever: /health says "unknown", never a quiet
    // "unlocked", and the next tick reads again and reports what it really is.
    await service.lockNoteSettled();
    expect(service.drainStatus()).toMatchObject({ locked: false, unknown: true });
    state = Promise.resolve({ isLocked: true, reasonCode: 'INSTALLATION_REVOKED' });
    await service.tick();
    await service.lockNoteSettled();
    expect(service.drainStatus()).toEqual({
      locked: true,
      reasonCode: 'INSTALLATION_REVOKED',
      waiting: 0,
    });
    db.close();
  });
});

describe('the service as main.ts builds it (fiscalServiceOptions)', () => {
  const neverAnswers = {
    getHardLockState: () => new Promise<any>(() => {}),
  };
  function build(options: Record<string, unknown>) {
    const db = new Database(':memory:');
    runMigrations(db);
    const service = new FiscalizationService(db, makeLogger(), {
      provider: okProvider,
      lockStateTimeoutMs: 20,
      ...options,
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
    return { db, service };
  }

  it('a lock state that does not answer, with a lock stored by the hard lock, refuses an invented order', async () => {
    const { db, service } = build(fiscalServiceOptions(neverAnswers, false, () => new Date()));
    db.prepare(
      `INSERT INTO local_config (key, value, updated_at) VALUES ('hard_lock_locked_at', '2026-12-21T09:00:00.000Z', datetime('now'))`
    ).run();
    await expect(service.issue(saleInput('made-up'))).rejects.toBeInstanceOf(FiscalLockedError);
    db.close();
  });

  it('the same service without the lock wired in refuses too (lockStateRequired)', async () => {
    const { db, service } = build({
      ...fiscalServiceOptions(neverAnswers, false, () => new Date()),
      lockState: undefined,
    });
    await expect(service.issue(saleInput('made-up'))).rejects.toBeInstanceOf(FiscalLockedError);
    db.close();
  });

  // Both options in the returned object are load-bearing: dropping `lockState` makes every issue
  // refuse on an unlocked gateway (lockStateRequired), dropping `now` compares with the wrong clock.
  const unlockedManager = { getHardLockState: async () => ({ isLocked: false }) };

  it('built from fiscalServiceOptions with an unlocked manager, an accepted sale is issued', async () => {
    const { db, service } = build(fiscalServiceOptions(unlockedManager, false, () => new Date()));
    expect((await service.issue(saleInput('any-order'))).status).toBe('succeeded');
    db.close();
  });

  it('the clock passed in is the one the fallback uses (2027 clock, last_unlocked 1 min older)', async () => {
    const NOW = Date.UTC(2027, 5, 1, 12, 0, 0);
    const { db, service } = build(fiscalServiceOptions(neverAnswers, false, () => new Date(NOW)));
    db.prepare(
      `INSERT INTO local_config (key, value, updated_at) VALUES ('hard_lock_last_unlocked_at', ?, datetime('now'))`
    ).run(new Date(NOW - 60_000).toISOString());
    expect((await service.issue(saleInput('any-order'))).status).toBe('succeeded');
    db.close();
  });

  it('the stored lock key is the one the hard lock writes', async () => {
    const { HARD_LOCK_LOCKED_AT_KEY, HARD_LOCK_LAST_UNLOCKED_KEY } =
      await import('../hard-lock.js');
    expect(HARD_LOCK_LOCKED_AT_KEY).toBe('hard_lock_locked_at');
    expect(HARD_LOCK_LAST_UNLOCKED_KEY).toBe('hard_lock_last_unlocked_at');
  });
});

describe('main.ts wires the lock the way these tests assume', () => {
  const main = readFileSync(fileURLToPath(new URL('../../main.ts', import.meta.url)), 'utf8');

  it('main.ts registers the hard-lock hook before any fiscal or order route', () => {
    const hook = main.indexOf('installHardLock(gateway, hardLockManager)');
    const fiscalRoutes = main.indexOf('registerFiscalRoutes(');
    expect(hook).toBeGreaterThan(-1);
    expect(fiscalRoutes).toBeGreaterThan(-1);
    expect(hook).toBeLessThan(fiscalRoutes);
    // Every route registration in main.ts comes after the hook.
    const firstRoute = main.search(/register[A-Za-z]*Routes\(/);
    expect(firstRoute).toBeGreaterThan(hook);
  });

  it.each([
    'fiscalServiceOptions(hardLockManager, fiscalProduction, () => trustedClock.getTrustedNow())',
    'registerHealthRoutes(gateway, config, hardLockManager, devicePairing, fiscalService, backup)',
  ])('contains %s', (line) => {
    expect(main).toContain(line);
  });
});
