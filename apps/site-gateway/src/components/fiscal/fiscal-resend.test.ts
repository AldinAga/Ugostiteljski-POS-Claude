import Database from 'better-sqlite3';
import Fastify, { type FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { runMigrations } from '../../database/migrate.js';
import {
  DeviceAuthService,
  generateDeviceCredential,
  registerDeviceAuth,
  sha256Hex,
} from '../../core/device-auth.js';
import { EmployeeAssertionVerifier } from '../../core/employee-assertion.js';
import {
  makeApproval,
  makeAssertion,
  makeKeyPair,
  type TestKeyPair,
} from '../../test-support/employee-assertion.js';
import { registerFiscalRoutes } from './fiscal-routes.js';
import { FiscalizationService } from './fiscalization.service.js';
import {
  FiscalProviderError,
  type FiscalInvoiceRequest,
  type FiscalizationProvider,
} from './types.js';

/**
 * POST /fiscal/invoices/:id/resend: a person puts a receipt that gave up (failed_terminal) back in
 * the queue. Through the HTTP routes with a real SQLite schema; only the PFR is a counting fake.
 * The point of every test is the same: ONE document, never a second one, and nothing sent without
 * a supervisor.
 */

const TENANT = 'tenant-resend';
const LOCATION = 'loc-resend';

interface Harness {
  db: Database.Database;
  app: FastifyInstance;
  service: FiscalizationService;
  emp: Record<string, string>;
  noPermission: Record<string, string>;
  otherTenant: Record<string, string>;
  keys: TestKeyPair;
  requests: FiscalInvoiceRequest[];
  failures: FiscalProviderError[];
  /** Runs inside the fake PFR, i.e. while the request is "on the wire". */
  onSend?: () => void;
}

function addDevice(db: Database.Database, id: string, tenant: string, location: string) {
  const credential = generateDeviceCredential();
  db.prepare(
    `INSERT INTO device (id, site_id, name, credential_hash, tenant_id, location_id, status)
     VALUES (?, 'site-resend', ?, ?, ?, ?, 'active')`
  ).run(id, id, sha256Hex(credential), tenant, location);
  db.prepare(
    `INSERT INTO fiscal_profiles (id, tenant_id, location_id, provider, active, storno_approval_threshold_minor)
     VALUES (?, ?, ?, 'mock', 1, 0)`
  ).run(`profile-${id}`, tenant, location);
  return { 'x-device-id': id, 'x-device-credential': credential };
}

function makeHarness(): Harness {
  const db = new Database(':memory:');
  db.pragma('foreign_keys = ON');
  runMigrations(db);
  const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } as any;
  const keys = makeKeyPair();
  const as = (device: Record<string, string>, tenant: string, permissions: string[]) => ({
    ...device,
    'x-employee-assertion': makeAssertion(keys, {
      tenant_id: tenant,
      employee_id: 'emp-1',
      permissions,
    }),
  });
  const device = addDevice(db, 'dev-main', TENANT, LOCATION);
  const emp = as(device, TENANT, ['pos.payments.refund']);
  const noPermission = as(device, TENANT, []);
  const otherTenant = as(addDevice(db, 'dev-other', 'tenant-other', LOCATION), 'tenant-other', [
    'pos.payments.refund',
  ]);

  const requests: FiscalInvoiceRequest[] = [];
  const failures: FiscalProviderError[] = [];
  let n = 0;
  const provider: FiscalizationProvider = {
    issueInvoice: async (_profile, request) => {
      requests.push(request);
      harness.onSend?.();
      const failure = failures.shift();
      if (failure) throw failure;
      n += 1;
      return {
        invoiceNumber: `REAL-${n}`,
        verificationUrl: 'https://example.invalid/v',
        qrCodeBase64: 'qr',
        signature: 'sig',
        taxItems: [],
        invoiceImageBase64: 'img',
        sdcDateTime: '2026-12-27T10:00:00.0000000+01:00',
        totalAmount: 0,
      };
    },
  };
  const service = new FiscalizationService(db, logger, { provider });
  const app = Fastify();
  registerDeviceAuth(app, new DeviceAuthService(db, logger), logger);
  registerFiscalRoutes(
    app,
    service,
    logger,
    new EmployeeAssertionVerifier({
      publicKey: keys.publicKey,
      now: () => new Date(),
      logger,
      observeIssuedAt: () => {},
    })
  );
  const harness: Harness = {
    db,
    app,
    service,
    emp,
    noPermission,
    otherTenant,
    keys,
    requests,
    failures,
  };
  return harness;
}

const saleBody = (orderId: string, paymentType: 'Cash' | 'Card' = 'Cash') => ({
  orderId,
  totalAmountMinor: 10000,
  items: [
    { name: 'Espreso', taxLabel: 'Đ', totalAmountMinor: 10000, unitPriceMinor: 5000, quantity: 2 },
  ],
  payments: [{ amountMinor: 10000, paymentType }],
});

describe('POST /fiscal/invoices/:id/resend', () => {
  let h: Harness;
  beforeEach(() => {
    h = makeHarness();
  });
  afterEach(async () => {
    await h.app.close();
    h.db.close();
  });

  const row = (id: string) =>
    h.db.prepare('SELECT * FROM fiscal_documents WHERE id = ?').get(id) as {
      status: string;
      attempt_count: number;
      invoice_number: string | null;
    };
  const docCount = () =>
    (h.db.prepare('SELECT COUNT(*) AS c FROM fiscal_documents').get() as { c: number }).c;
  const approval = (docId: string) =>
    makeApproval(h.keys, {
      tenant_id: TENANT,
      approver_id: 'sup-1',
      requester_id: 'emp-1',
      document_id: docId,
    });
  const resend = (id: string, token?: string, headers = h.emp) =>
    h.app.inject({
      method: 'POST',
      url: `/fiscal/invoices/${id}/resend`,
      headers: token ? { ...headers, 'x-approval-assertion': token } : headers,
    });

  /** A sale the PFR rejected for good: failed_terminal after its first attempt. */
  async function givenGivenUpSale(orderId = 'order-1', paymentType: 'Cash' | 'Card' = 'Cash') {
    h.failures.push(new FiscalProviderError('Odbijeno', false, 'REJECTED'));
    await h.app.inject({
      method: 'POST',
      url: '/fiscal/invoices',
      headers: { ...h.emp },
      payload: saleBody(orderId, paymentType),
    });
    const doc = h.db.prepare('SELECT id, status FROM fiscal_documents').get() as {
      id: string;
      status: string;
    };
    expect(doc.status).toBe('failed_terminal');
    return doc.id;
  }

  it('with a supervisor approval puts the SAME document back in the queue; the worker then sends it once with the same body', async () => {
    const id = await givenGivenUpSale();
    const firstBody = JSON.stringify(h.requests[0]);

    const res = await resend(id, approval(id));
    expect(res.statusCode).toBe(202);
    expect(row(id)).toMatchObject({ status: 'failed_retryable', attempt_count: 0 });
    // The route itself sends nothing: only the worker does.
    expect(h.requests).toHaveLength(1);

    await h.service.tick();
    expect(row(id)).toMatchObject({ status: 'succeeded', invoice_number: 'REAL-1' });
    expect(docCount()).toBe(1);
    expect(h.requests).toHaveLength(2);
    expect(JSON.stringify(h.requests[1])).toBe(firstBody);
  });

  const audit = () =>
    h.db.prepare('SELECT * FROM fiscal_resends').all() as Array<Record<string, unknown>>;
  /** The order the gateway knows, with one payment of the given status for the full amount. */
  function seedOrder(
    orderId: string,
    paymentStatus: 'captured' | 'voided',
    method: 'cash' | 'card' | 'online' = 'cash'
  ) {
    h.db
      .prepare(
        `INSERT INTO local_orders (id, tenant_id, location_id, business_date, local_sequence, created_at)
         VALUES (?, ?, ?, '2026-12-27', 1, '2026-12-27 09:00:00')`
      )
      .run(orderId, TENANT, LOCATION);
    h.db
      .prepare(
        `INSERT INTO local_payments (id, local_order_id, tenant_id, location_id, amount_minor, status, method_type)
         VALUES (?, ?, ?, ?, 10000, ?, ?)`
      )
      .run(`pay-${orderId}`, orderId, TENANT, LOCATION, paymentStatus, method);
  }

  it('records who resent it, who approved it and what it had failed with, in the same step', async () => {
    const id = await givenGivenUpSale();
    const token = approval(id);
    expect((await resend(id, token)).statusCode).toBe(202);
    expect(audit()).toEqual([
      expect.objectContaining({
        fiscal_document_id: id,
        tenant_id: TENANT,
        location_id: LOCATION,
        resent_by_employee_id: 'emp-1',
        approved_by_employee_id: 'sup-1',
        approval_assertion: token,
        previous_attempt_count: 1,
        previous_error: expect.stringContaining('Odbijeno'),
      }),
    ]);
  });

  it('a refused resend leaves no record, and a double tap leaves exactly one', async () => {
    const id = await givenGivenUpSale();
    await resend(id); // no approval: refused
    expect(audit()).toEqual([]);
    await Promise.all([resend(id, approval(id)), resend(id, approval(id))]);
    expect(audit()).toHaveLength(1);
  });

  it('is refused when the payment of that receipt was voided (409 PAYMENT_VOIDED), queueing nothing', async () => {
    const id = await givenGivenUpSale('order-v');
    seedOrder('order-v', 'voided');
    const res = await resend(id, approval(id));
    expect(res.statusCode).toBe(409);
    expect(res.json().code).toBe('PAYMENT_VOIDED');
    expect(row(id).status).toBe('failed_terminal');
    expect(audit()).toEqual([]);
  });

  it('is refused when the same amount is now taken another way (the receipt says cash, the order was paid by card)', async () => {
    const id = await givenGivenUpSale('order-c'); // the receipt's tender is Cash
    seedOrder('order-c', 'captured', 'card');
    const res = await resend(id, approval(id));
    expect(res.statusCode).toBe(409);
    expect(res.json().code).toBe('PAYMENT_VOIDED');
    expect(row(id).status).toBe('failed_terminal');
    expect(audit()).toEqual([]);
  });

  it('is allowed for a QR bill whose guest paid online: the till fiscalizes method online as Card, so it matches', async () => {
    const id = await givenGivenUpSale('order-q', 'Card'); // the receipt's tender is Card
    seedOrder('order-q', 'captured', 'online'); // as adopted from the cloud (local-order.service.ts)
    expect((await resend(id, approval(id))).statusCode).toBe(202);
    expect(row(id).status).toBe('failed_retryable');
  });

  it('is atomic: when the record cannot be written the status stays failed_terminal and nothing is queued', async () => {
    const id = await givenGivenUpSale();
    h.db.exec('DROP TABLE fiscal_resends');
    const res = await resend(id, approval(id));
    expect(res.statusCode).toBe(500);
    expect(row(id).status).toBe('failed_terminal');
    await h.service.tick();
    expect(h.requests).toHaveLength(1); // only the original attempt: nothing was queued
  });

  it('is allowed while the order still holds its full captured payment', async () => {
    const id = await givenGivenUpSale('order-p');
    seedOrder('order-p', 'captured');
    expect((await resend(id, approval(id))).statusCode).toBe(202);
  });

  /**
   * The worker, not only resend: a receipt waits for an unreachable PFR (failed_retryable, up to
   * 24 h), and the payment can change meanwhile. The PFR must not get a request for money that is
   * no longer taken. The order is seeded BEFORE the sale so the first attempt (PFR down) leaves a
   * waiting document, then the payment changes, then the worker's tick runs.
   */
  // The default failure is a definite refusal by the PFR (429, retryable): nothing can have been
  // issued by that attempt. A timeout or a 5xx, which may have been taken, is tested separately.
  const definiteRefusal = () => new FiscalProviderError('PFR zauzet', true, 'BUSY', 429);
  async function givenWaitingSale(
    orderId: string,
    tender: 'Cash' | 'Card' = 'Cash',
    failure: FiscalProviderError = definiteRefusal()
  ) {
    h.failures.push(failure);
    await h.app.inject({
      method: 'POST',
      url: '/fiscal/invoices',
      headers: { ...h.emp },
      payload: saleBody(orderId, tender),
    });
    const doc = h.db.prepare('SELECT id, status FROM fiscal_documents').get() as {
      id: string;
      status: string;
    };
    expect(doc.status).toBe('failed_retryable');
    expect(h.requests).toHaveLength(1);
    // Due now, so the next tick picks it up.
    h.db.prepare(`UPDATE fiscal_documents SET next_attempt_at = '2000-01-01T00:00:00.000Z'`).run();
    return doc.id;
  }

  it('the worker still sends a waiting receipt whose payment is intact (control)', async () => {
    seedOrder('order-w1', 'captured');
    const id = await givenWaitingSale('order-w1');
    await h.service.tick();
    expect(row(id).status).toBe('succeeded');
    expect(h.requests).toHaveLength(2);
  });

  it('the worker does not send a waiting receipt whose payment was voided: terminal PAYMENT_VOIDED, no PFR request', async () => {
    seedOrder('order-w2', 'captured');
    const id = await givenWaitingSale('order-w2');
    h.db
      .prepare(`UPDATE local_payments SET status = 'voided' WHERE local_order_id = 'order-w2'`)
      .run();
    await h.service.tick();
    expect(h.requests).toHaveLength(1); // only the first attempt, made before the void
    expect(row(id)).toMatchObject({ status: 'failed_terminal', invoice_number: null });
    expect(
      (
        h.db.prepare('SELECT last_error AS e FROM fiscal_documents WHERE id = ?').get(id) as {
          e: string;
        }
      ).e
    ).toBe('PAYMENT_VOIDED');
    // And a person cannot push it back through resend either.
    const res = await resend(id, approval(id));
    expect(res.statusCode).toBe(409);
    expect(res.json().code).toBe('PAYMENT_VOIDED');
  });

  it('the worker does not send a waiting cash receipt when the same amount is now taken by card', async () => {
    seedOrder('order-w3', 'captured'); // cash, as the receipt says
    const id = await givenWaitingSale('order-w3');
    h.db
      .prepare(`UPDATE local_payments SET method_type = 'card' WHERE local_order_id = 'order-w3'`)
      .run();
    await h.service.tick();
    expect(h.requests).toHaveLength(1);
    expect(row(id).status).toBe('failed_terminal');
  });

  const failedEvents = () =>
    h.db
      .prepare(`SELECT aggregate_id AS id FROM outbox WHERE event_type = 'fiscal.document.failed'`)
      .all() as Array<{ id: string }>;
  const lastError = (id: string) =>
    (
      h.db.prepare('SELECT last_error AS e FROM fiscal_documents WHERE id = ?').get(id) as {
        e: string;
      }
    ).e;

  it.each([
    [
      'a timeout or lost connection (no status)',
      () => new FiscalProviderError('timeout', true, 'NETWORK_ERROR'),
    ],
    ['a 5xx', () => new FiscalProviderError('PFR greška', true, 'E', 503)],
    ['an empty 204', () => new FiscalProviderError('204', true, 'EMPTY_RESPONSE', 204)],
  ])(
    'after %s the PFR may have issued it: voided payment parks it for a check, no request, and NOT "never issued" to the cloud',
    async (_name, failure) => {
      seedOrder('order-u', 'captured');
      const id = await givenWaitingSale('order-u', 'Cash', failure());
      h.db
        .prepare(`UPDATE local_payments SET status = 'voided' WHERE local_order_id = 'order-u'`)
        .run();
      await h.service.tick();
      expect(h.requests).toHaveLength(1); // nothing sent after the void
      expect(row(id)).toMatchObject({ status: 'failed_terminal', invoice_number: null });
      expect(lastError(id)).toMatch(/^PAYMENT_VOIDED_CHECK_PFR/);
      expect(failedEvents()).toEqual([]);
    }
  );

  it('a receipt parked for a PFR check is visible to the operator: the banner counts it and the list flags it', async () => {
    seedOrder('order-v', 'captured');
    const id = await givenWaitingSale(
      'order-v',
      'Cash',
      new FiscalProviderError('timeout', true, 'NETWORK_ERROR')
    );
    h.db
      .prepare(`UPDATE local_payments SET status = 'voided' WHERE local_order_id = 'order-v'`)
      .run();
    // Before the tick: waiting, nothing to check yet.
    expect(h.service.queueStatus().needsPfrCheck).toBe(0);
    await h.service.tick();
    const scope = { tenantId: TENANT, locationId: LOCATION };
    const status = h.service.queueStatus(scope);
    expect(status).toMatchObject({ needsPfrCheck: 1, failedTerminal: 0, degraded: true });
    expect(h.service.listRecent(scope, 10).find((d) => d.id === id)?.needsPfrCheck).toBe(true);
    // Another location sees none of it.
    expect(h.service.queueStatus({ tenantId: TENANT, locationId: 'other' }).needsPfrCheck).toBe(0);
    // A document that simply gave up (definite refusal) is a failedTerminal, not a check.
    h.db.prepare(`UPDATE fiscal_documents SET last_error = 'PAYMENT_VOIDED'`).run();
    expect(h.service.queueStatus(scope).needsPfrCheck).toBe(0);
  });

  it('the attempt is on record before the request leaves, so a crash mid-send reads as "may have been issued"', async () => {
    seedOrder('order-x', 'captured');
    let seenDuringSend: unknown;
    h.onSend = () => {
      seenDuringSend = h.db
        .prepare(
          `SELECT http_status AS s, error_message AS e, completed_at AS c FROM fiscal_attempts
            WHERE fiscal_document_id IN (SELECT id FROM fiscal_documents) ORDER BY rowid DESC LIMIT 1`
        )
        .get();
    };
    await h.app.inject({
      method: 'POST',
      url: '/fiscal/invoices',
      headers: { ...h.emp },
      payload: saleBody('order-x'),
    });
    expect(seenDuringSend).toEqual({ s: null, e: null, c: null });
    // And once answered the same row carries the status: one row per attempt.
    expect(
      h.db.prepare(`SELECT http_status AS s, completed_at AS c FROM fiscal_attempts`).all()
    ).toEqual([{ s: 200, c: expect.any(String) }]);
  });

  it('after a definite refusal the voided receipt IS reported to the cloud as never issued', async () => {
    seedOrder('order-d', 'captured');
    const id = await givenWaitingSale('order-d'); // 429
    h.db
      .prepare(`UPDATE local_payments SET status = 'voided' WHERE local_order_id = 'order-d'`)
      .run();
    await h.service.tick();
    expect(lastError(id)).toBe('PAYMENT_VOIDED');
    expect(failedEvents()).toEqual([{ id }]);
  });

  it('a waiting STORNO is still sent when the order payments changed: a refund exists because the money went back', async () => {
    const sale = await h.app.inject({
      method: 'POST',
      url: '/fiscal/invoices',
      headers: { ...h.emp },
      payload: saleBody('order-rw'),
    });
    const saleId = sale.json().document.id as string;
    h.failures.push(definiteRefusal()); // the storno's first attempt: PFR busy, it waits
    await h.app.inject({
      method: 'POST',
      url: `/fiscal/invoices/${saleId}/refund`,
      headers: { ...h.emp, 'x-approval-assertion': approval(saleId) },
    });
    const refund = h.db
      .prepare(`SELECT id, status FROM fiscal_documents WHERE transaction_type = 'Refund'`)
      .get() as { id: string; status: string };
    expect(refund.status).toBe('failed_retryable');
    // The sale's payment is voided or replaced since: exactly the state that must not stop a storno.
    seedOrder('order-rw', 'voided');
    h.db.prepare(`UPDATE fiscal_documents SET next_attempt_at = '2000-01-01T00:00:00.000Z'`).run();
    await h.service.tick();
    expect(row(refund.id).status).toBe('succeeded');
    expect(h.requests).toHaveLength(3); // sale, busy storno, storno sent
  });

  it('a double tap queues it once: the second answer is 409 ALREADY_QUEUED and nothing extra is sent', async () => {
    const id = await givenGivenUpSale();
    // Two supervisors approved at once (two distinct tokens): only the claim UPDATE decides.
    const [a, b] = await Promise.all([resend(id, approval(id)), resend(id, approval(id))]);

    expect([a.statusCode, b.statusCode].sort()).toEqual([202, 409]);
    const loser = a.statusCode === 409 ? a : b;
    expect(loser.json().code).toBe('ALREADY_QUEUED');
    await h.service.tick();
    await h.service.tick();
    expect(h.requests).toHaveLength(2); // the original attempt + exactly one resend
    expect(docCount()).toBe(1);
  });

  it('replaying the same approval token is refused (single use), so a second tap cannot ride on it', async () => {
    const id = await givenGivenUpSale();
    const token = approval(id);
    expect((await resend(id, token)).statusCode).toBe(202);
    const again = await resend(id, token);
    expect(again.statusCode).toBe(403);
    expect(again.json().code).toBe('APPROVAL_INVALID');
    await h.service.tick();
    expect(h.requests).toHaveLength(2);
  });

  it('a receipt that already succeeded is 409 ALREADY_FISCALIZED and is not touched', async () => {
    const res0 = await h.app.inject({
      method: 'POST',
      url: '/fiscal/invoices',
      headers: { ...h.emp },
      payload: saleBody('order-ok'),
    });
    const id = res0.json().document.id as string;
    const res = await resend(id, approval(id));
    expect(res.statusCode).toBe(409);
    expect(res.json().code).toBe('ALREADY_FISCALIZED');
    expect(row(id)).toMatchObject({ status: 'succeeded', invoice_number: 'REAL-1' });
    expect(h.requests).toHaveLength(1);
  });

  it('a receipt that is still waiting its turn (failed_retryable) is 409 ALREADY_QUEUED', async () => {
    h.failures.push(new FiscalProviderError('PFR nedostupan', true, 'NETWORK_ERROR'));
    await h.app.inject({
      method: 'POST',
      url: '/fiscal/invoices',
      headers: { ...h.emp },
      payload: saleBody('order-wait'),
    });
    const { id } = h.db.prepare('SELECT id FROM fiscal_documents').get() as { id: string };
    expect(row(id).status).toBe('failed_retryable');
    const res = await resend(id, approval(id));
    expect(res.statusCode).toBe(409);
    expect(res.json().code).toBe('ALREADY_QUEUED');
  });

  it('a failed storno is not resent (NOT_RESENDABLE): a storno is issued again from the till', async () => {
    const sale = await h.app.inject({
      method: 'POST',
      url: '/fiscal/invoices',
      headers: { ...h.emp },
      payload: saleBody('order-r'),
    });
    const saleId = sale.json().document.id as string;
    h.failures.push(new FiscalProviderError('Odbijeno', false, 'REJECTED'));
    await h.app.inject({
      method: 'POST',
      url: `/fiscal/invoices/${saleId}/refund`,
      headers: { ...h.emp, 'x-approval-assertion': approval(saleId) },
    });
    const refund = h.db
      .prepare(`SELECT id, status FROM fiscal_documents WHERE transaction_type = 'Refund'`)
      .get() as { id: string; status: string };
    expect(refund.status).toBe('failed_terminal');

    const res = await resend(refund.id, approval(refund.id));
    expect(res.statusCode).toBe(409);
    expect(res.json().code).toBe('NOT_RESENDABLE');
    expect(row(refund.id).status).toBe('failed_terminal');
  });

  it('without a supervisor approval it is 403 APPROVAL_REQUIRED and the receipt stays given up', async () => {
    const id = await givenGivenUpSale();
    const res = await resend(id);
    expect(res.statusCode).toBe(403);
    expect(res.json().code).toBe('APPROVAL_REQUIRED');
    expect(res.json().error).toMatch(/ponovno slanje/i);
    expect(row(id).status).toBe('failed_terminal');
  });

  it('an approval issued for another document is refused (APPROVAL_INVALID)', async () => {
    const id = await givenGivenUpSale();
    const res = await resend(id, approval('some-other-document'));
    expect(res.statusCode).toBe(403);
    expect(res.json().code).toBe('APPROVAL_INVALID');
    expect(row(id).status).toBe('failed_terminal');
  });

  it('an employee without the refund permission is 403 even with an approval', async () => {
    const id = await givenGivenUpSale();
    const res = await resend(id, approval(id), h.noPermission);
    expect(res.statusCode).toBe(403);
    expect(row(id).status).toBe('failed_terminal');
  });

  it("another tenant's document is a 404 that reveals nothing, even without an approval", async () => {
    const id = await givenGivenUpSale();
    const res = await resend(id, undefined, h.otherTenant);
    expect(res.statusCode).toBe(404);
    expect(row(id).status).toBe('failed_terminal');
  });
});
