import Database from 'better-sqlite3';
import Fastify from 'fastify';
import { describe, expect, it, vi } from 'vitest';
import { runMigrations } from '../../database/migrate.js';
import { registerHealthRoutes } from '../../api/health.js';
import { EmployeeAssertionVerifier } from '../../core/employee-assertion.js';
import { DeviceAuthService, registerDeviceAuth } from '../../core/device-auth.js';
import type { Config } from '../../config/index.js';
import { HardLockManager, hardLockAllowlist, installHardLock } from '../hard-lock.js';
import type { HardLockDeps } from '../hard-lock.js';
import { registerFiscalRoutes } from './fiscal-routes.js';
import { FiscalizationService, classifyFiscalError } from './fiscalization.service.js';
import { FiscalProviderError, type FiscalizationProvider } from './types.js';
import { makeKeyPair } from '../../test-support/employee-assertion.js';

/**
 * What an operator and the till can see while the PFR is down. The retry policy is NOT under test
 * and is not changed: the document still gives up after 5 attempts (see fiscal-pfr-long-outage).
 * This is only the visibility: counts on /health and on the till's own route, a degraded switch
 * (3 attempts, or 5 minutes, or one that gave up), one error line per outage, and an error
 * category that never carries the PFR's own text.
 *
 * Real: FiscalizationService with production retry defaults, its tick(), the SQLite schema, the
 * real health route and the real /fiscal/queue route. Stubbed: the PFR, which fails like a refused
 * connection, and the lock (never locked: this is about the unlocked gateway).
 */

const PFR_TEXT = 'PFR nedostupan (ECONNREFUSED 10.1.2.3:8080) PIB 123456789';

function seedPaidOrder(db: Database.Database, id: string, location = 'l'): void {
  db.prepare(
    `INSERT INTO local_orders (id, tenant_id, location_id, business_date, local_sequence, created_at)
     VALUES (?, 't', ?, '2026-12-23', 1, '2026-12-23 09:00:00')`
  ).run(id, location);
  db.prepare(
    `INSERT INTO local_order_items (id, local_order_id, product_name, quantity, unit_price_minor, line_total_minor)
     VALUES (?, ?, 'Kafa', 1, 100, 100)`
  ).run(`item-${id}`, id);
  db.prepare(
    `INSERT INTO local_payments (id, local_order_id, tenant_id, location_id, amount_minor, status)
     VALUES (?, ?, 't', ?, 100, 'captured')`
  ).run(`pay-${id}`, id, location);
}

const sale = (orderId: string, locationId = 'l') => ({
  tenantId: 't',
  locationId,
  orderId,
  totalAmountMinor: 100,
  items: [{ name: 'Kafa', taxLabel: 'Đ', totalAmountMinor: 100, unitPriceMinor: 100, quantity: 1 }],
  payments: [{ amountMinor: 100, paymentType: 'Cash' as const }],
});

function build() {
  const db = new Database(':memory:');
  runMigrations(db);
  const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } as any;
  let pfrUp = false;
  const provider: FiscalizationProvider = {
    issueInvoice: async () => {
      if (!pfrUp) throw new FiscalProviderError(PFR_TEXT, true);
      return {
        invoiceNumber: 'REAL-1',
        verificationUrl: 'https://example.invalid/v',
        qrCodeBase64: 'qr',
        signature: 'sig',
        taxItems: [],
        invoiceImageBase64: 'img',
        sdcDateTime: '2026-12-23T10:00:00.0000000+01:00',
        totalAmount: 0,
      };
    },
  };
  const service = new FiscalizationService(db, logger, {
    provider,
    lockState: async () => ({ isLocked: false }),
  });
  for (const location of ['l', 'other']) {
    service.upsertProfile({
      id: `p-${location}`,
      tenant_id: 't',
      location_id: location,
      provider: 'mock',
      base_url: null,
      api_key_ref: null,
      pfr_type: 'LPFR',
      business_name: null,
      tin: null,
      active: 1,
      fiscal_compliance_mode: 'optional',
    });
  }
  const tickDue = async () => {
    db.prepare(
      `UPDATE fiscal_documents SET next_attempt_at = NULL WHERE status = 'failed_retryable'`
    ).run();
    await service.tick();
  };
  return { db, service, logger, tickDue, pfrUp: () => (pfrUp = true) };
}

async function app(g: ReturnType<typeof build>) {
  const a = Fastify();
  a.addHook('onRequest', async (request) => {
    (request as any).tenantId = 't';
    (request as any).locationId = 'l';
  });
  registerHealthRoutes(
    a,
    {} as any,
    { getStatus: async () => ({ isLocked: false, cloudReachable: true }) } as any,
    {} as any,
    g.service
  );
  registerFiscalRoutes(
    a,
    g.service,
    g.logger,
    new EmployeeAssertionVerifier({
      publicKey: makeKeyPair().publicKey,
      now: () => new Date(),
      logger: g.logger,
      observeIssuedAt: () => {},
    })
  );
  return a;
}

describe('PFR outage visibility', () => {
  it('a fresh failure is counted as waiting but is not yet an outage', async () => {
    const g = build();
    seedPaidOrder(g.db, 'o-1');
    await g.service.issue(sale('o-1'));
    const a = await app(g);

    const health = (await a.inject({ method: 'GET', url: '/health' })).json();
    // The gateway is not locked, and the receipt that waits is still on /health.
    expect(health.fiscalDrain).toMatchObject({ locked: false, waiting: 1, failedTerminal: 0 });
    expect(health.fiscalDrain.degraded).toBe(false);
    expect(health.status).toBe('ok');
    await a.close();
  });

  it('after 3 failed attempts the queue is degraded on /health and on the till route', async () => {
    const g = build();
    seedPaidOrder(g.db, 'o-1');
    await g.service.issue(sale('o-1'));
    await g.tickDue();
    await g.tickDue();
    const a = await app(g);

    const health = (await a.inject({ method: 'GET', url: '/health' })).json();
    expect(health.status).toBe('degraded');
    expect(health.fiscalDrain).toMatchObject({
      waiting: 1,
      failedTerminal: 0,
      degraded: true,
      lastError: 'no_connection',
    });
    expect(typeof health.fiscalDrain.oldestWaitingSince).toBe('string');

    const queue = (await a.inject({ method: 'GET', url: '/fiscal/queue' })).json();
    expect(queue).toMatchObject({ waiting: 1, failedTerminal: 0, degraded: true });
    await a.close();
  });

  it('five minutes of waiting is an outage even after a single attempt', async () => {
    const g = build();
    seedPaidOrder(g.db, 'o-1');
    await g.service.issue(sale('o-1'));
    expect(g.service.queueStatus().degraded).toBe(false);
    g.db.prepare(`UPDATE fiscal_documents SET created_at = datetime('now', '-6 minutes')`).run();
    expect(g.service.queueStatus().degraded).toBe(true);
    g.db.prepare(`UPDATE fiscal_documents SET created_at = datetime('now', '-4 minutes')`).run();
    expect(g.service.queueStatus().degraded).toBe(false);
  });

  it('never publishes the PFR text: not on /health, not on the till route, only a category', async () => {
    const g = build();
    seedPaidOrder(g.db, 'o-1');
    await g.service.issue(sale('o-1'));
    await g.tickDue();
    await g.tickDue();
    const a = await app(g);
    const bodies = [
      (await a.inject({ method: 'GET', url: '/health' })).body,
      (await a.inject({ method: 'GET', url: '/fiscal/queue' })).body,
    ];
    for (const body of bodies) {
      expect(body).not.toContain('ECONNREFUSED');
      expect(body).not.toContain('10.1.2.3');
      expect(body).not.toContain('123456789');
    }
    await a.close();
  });

  it('classifies error text into categories and keeps no raw text', () => {
    expect(classifyFiscalError('This operation was aborted')).toBe('timeout');
    expect(classifyFiscalError('PFR nedostupan (ECONNREFUSED)')).toBe('no_connection');
    expect(classifyFiscalError('PFR returned HTTP 400')).toBe('rejected');
    expect(classifyFiscalError('FISCAL_PROFILE_NOT_CONFIGURED')).toBe('rejected');
    expect(classifyFiscalError('something unexpected')).toBe('other');
  });

  it('logs the outage once, however many ticks it lasts, and again for the next outage', async () => {
    const g = build();
    seedPaidOrder(g.db, 'o-1');
    await g.service.issue(sale('o-1'));
    await g.tickDue();
    await g.tickDue();
    await g.tickDue();
    const outageLines = () =>
      g.logger.error.mock.calls.filter((c: any[]) => String(c[1]).startsWith('PFR nedostupan'));
    expect(outageLines()).toHaveLength(1);
    expect(outageLines()[0][0]).toMatchObject({ waiting: 1, lastError: 'no_connection' });
    // The log context carries the category, not the PFR's text.
    expect(JSON.stringify(outageLines()[0][0])).not.toContain('ECONNREFUSED');

    // The PFR comes back, the queue drains, a later outage is reported afresh.
    g.pfrUp();
    await g.tickDue();
    expect(g.service.queueStatus().waiting).toBe(0);
    expect(outageLines()).toHaveLength(1);
  });

  it('a document that gave up keeps the queue degraded and is counted, so the loss is not silent', async () => {
    const g = build();
    seedPaidOrder(g.db, 'o-1');
    await g.service.issue(sale('o-1'));
    for (let i = 0; i < 6; i++) await g.tickDue();
    expect(
      (g.db.prepare(`SELECT status FROM fiscal_documents`).get() as { status: string }).status
    ).toBe('failed_terminal');
    const status = g.service.queueStatus();
    expect(status).toMatchObject({ waiting: 0, failedTerminal: 1, degraded: true });
  });

  it('GET /fiscal/queue refuses an unpaired caller with 401 and shows no counts', async () => {
    const g = build();
    seedPaidOrder(g.db, 'o-1');
    await g.service.issue(sale('o-1'));
    const a = Fastify();
    // Default-deny device auth, the same hook main.ts installs: no credential headers, no entry.
    registerDeviceAuth(a, new DeviceAuthService(g.db, g.logger), g.logger, {});
    registerFiscalRoutes(
      a,
      g.service,
      g.logger,
      new EmployeeAssertionVerifier({
        publicKey: makeKeyPair().publicKey,
        now: () => new Date(),
        logger: g.logger,
        observeIssuedAt: () => {},
      })
    );
    const res = await a.inject({ method: 'GET', url: '/fiscal/queue' });
    expect(res.statusCode).toBe(401);
    expect(res.json().error.code).toBe('DEVICE_UNAUTHORIZED');
    expect(res.body).not.toContain('waiting');
    await a.close();
  });

  it.each([
    ['suspended', 'ENTITLEMENT_SUSPENDED'],
    ['revoked', 'INSTALLATION_REVOKED'],
    ['expired', 'ENTITLEMENT_EXPIRED'],
  ])(
    'GET /fiscal/queue answers 423 under a hard lock (%s) and 200 without one',
    async (_n, code) => {
      const g = build();
      const manager = new HardLockManager({} as Config, {} as unknown as HardLockDeps, g.logger);
      const spy = vi.spyOn(manager, 'getHardLockState');
      const a = Fastify();
      a.addHook('onRequest', async (request) => {
        (request as any).tenantId = 't';
        (request as any).locationId = 'l';
      });
      installHardLock(a, manager);
      registerFiscalRoutes(
        a,
        g.service,
        g.logger,
        new EmployeeAssertionVerifier({
          publicKey: makeKeyPair().publicKey,
          now: () => new Date(),
          logger: g.logger,
          observeIssuedAt: () => {},
        })
      );

      spy.mockResolvedValue({
        isLocked: false,
        reason: '',
        reasonCode: 'OK',
        allowlistedActions: [],
      });
      expect((await a.inject({ method: 'GET', url: '/fiscal/queue' })).statusCode).toBe(200);

      spy.mockResolvedValue({
        isLocked: true,
        reason: 'zaključano',
        reasonCode: code,
        lockedAt: '2026-12-21T09:00:00Z',
        allowlistedActions: hardLockAllowlist({} as Config),
      });
      const locked = await a.inject({ method: 'GET', url: '/fiscal/queue' });
      expect(locked.statusCode).toBe(423);
      expect(locked.json()).toMatchObject({ error: 'Locked', reasonCode: code });
      expect(locked.body).not.toContain('waiting');
      await a.close();
    }
  );

  it("the till's route counts only its own location", async () => {
    const g = build();
    seedPaidOrder(g.db, 'o-1');
    seedPaidOrder(g.db, 'o-2', 'other');
    await g.service.issue(sale('o-1'));
    await g.service.issue(sale('o-2', 'other'));
    const a = await app(g);
    const queue = (await a.inject({ method: 'GET', url: '/fiscal/queue' })).json();
    expect(queue.waiting).toBe(1);
    // /health is gateway-wide.
    const health = (await a.inject({ method: 'GET', url: '/health' })).json();
    expect(health.fiscalDrain.waiting).toBe(2);
    await a.close();
  });
});
