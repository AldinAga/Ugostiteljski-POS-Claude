import Database from 'better-sqlite3';
import Fastify, { type FastifyInstance } from 'fastify';
import { randomUUID } from 'node:crypto';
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
  makeAssertion,
  makeKeyPair,
  type TestKeyPair,
} from '../../test-support/employee-assertion.js';
import { LocalOrderService } from '../orders/local-order.service.js';
import { registerOrderRoutes } from '../orders/order-routes.js';
import { registerFiscalRoutes } from './fiscal-routes.js';
import { FiscalizationService } from './fiscalization.service.js';
import { ReceiptModeService } from './receipt-mode.service.js';
import { registerReceiptRoutes } from './receipt-routes.js';

/**
 * Fiscal or non-fiscal receipt, and the training mode behind it, through the real routes and a real
 * SQLite schema. The rule under test: a non-fiscal close exists in training mode OR at a location
 * that is not an obligor ('optional'). An obligor ('required', or no profile) gets it only while
 * training, so once training has ended for good (the first real receipt) it has no way to close a
 * bill without fiscalising it; every switch and every pro-forma leaves a record.
 */

const TENANT = 'tenant-rc';
const LOCATION = 'loc-rc';

describe('receipt choice and training mode', () => {
  let db: Database.Database;
  let app: FastifyInstance;
  let keys: TestKeyPair;
  let device: Record<string, string>;
  let orders: LocalOrderService;
  let fiscal: FiscalizationService;
  let realPfrCalls: number;

  const as = (employeeId: string, permissions: string[]) => ({
    ...device,
    'x-employee-assertion': makeAssertion(keys, {
      tenant_id: TENANT,
      employee_id: employeeId,
      permissions,
    }),
  });
  const owner = () => as('owner-1', ['fiscal.training.manage']);

  const setProfile = (mode: 'required' | 'optional') =>
    fiscal.upsertProfile({
      id: 'p-1',
      tenant_id: TENANT,
      location_id: LOCATION,
      provider: 'mock',
      base_url: null,
      api_key_ref: null,
      pfr_type: 'LPFR',
      business_name: null,
      tin: null,
      active: 1,
      fiscal_compliance_mode: mode,
    });
  const training = (enabled: boolean, headers = owner()) =>
    app.inject({ method: 'PUT', url: '/fiscal/training-mode', headers, payload: { enabled } });
  const mode = async () =>
    (await app.inject({ method: 'GET', url: '/fiscal/receipt-mode', headers: device })).json();
  const newOrder = (priceMinor = 480) => {
    const id = randomUUID();
    orders.createOrder({
      id,
      tenantId: TENANT,
      locationId: LOCATION,
      type: 'dine_in',
      currency: 'RSD',
      businessDate: '2026-12-28',
    });
    orders.addItem(id, {
      id: randomUUID(),
      productName: 'Kafa',
      quantity: 1,
      unitPriceMinor: priceMinor,
    });
    return id;
  };
  const pay = (orderId: string, amountMinor: number, receiptKind?: string) =>
    app.inject({
      method: 'POST',
      url: `/orders/${orderId}/payments`,
      headers: device,
      payload: { amountMinor, ...(receiptKind ? { receiptKind } : {}) },
    });
  const count = (sql: string, ...p: unknown[]) => (db.prepare(sql).get(...p) as { c: number }).c;
  const invoice = (orderId: string) =>
    app.inject({
      method: 'POST',
      url: '/fiscal/invoices',
      headers: device,
      payload: {
        orderId,
        totalAmountMinor: 480,
        items: [
          { name: 'Kafa', taxLabel: 'Đ', totalAmountMinor: 480, unitPriceMinor: 480, quantity: 1 },
        ],
        payments: [{ amountMinor: 480, paymentType: 'Cash' }],
      },
    });

  beforeEach(async () => {
    db = new Database(':memory:');
    db.pragma('foreign_keys = ON');
    runMigrations(db);
    const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } as any;
    keys = makeKeyPair();
    const credential = generateDeviceCredential();
    db.prepare(
      `INSERT INTO device (id, site_id, name, credential_hash, tenant_id, location_id, status)
       VALUES ('dev-1', 'site-rc', 'dev-1', ?, ?, ?, 'active')`
    ).run(sha256Hex(credential), TENANT, LOCATION);
    device = { 'x-device-id': 'dev-1', 'x-device-credential': credential };

    realPfrCalls = 0;
    const receiptMode = new ReceiptModeService(db);
    fiscal = new FiscalizationService(db, logger, {
      // Stands for the real PFR: a training document must never get here.
      provider: {
        issueInvoice: async () => {
          realPfrCalls++;
          return {
            invoiceNumber: 'REAL-1',
            verificationUrl: 'https://example.invalid/v',
            qrCodeBase64: 'qr',
            signature: 'sig',
            taxItems: [],
            invoiceImageBase64: 'img',
            sdcDateTime: '2026-12-28T10:00:00.0000000+01:00',
            totalAmount: 0,
          };
        },
      },
      isTraining: (tenantId, locationId) => receiptMode.isTraining({ tenantId, locationId }),
    });
    orders = new LocalOrderService(db, logger);
    const verifier = new EmployeeAssertionVerifier({
      publicKey: keys.publicKey,
      now: () => new Date(),
      logger,
      observeIssuedAt: () => {},
    });
    app = Fastify();
    registerDeviceAuth(app, new DeviceAuthService(db, logger), logger);
    registerFiscalRoutes(app, fiscal, logger, verifier, { receiptMode });
    registerReceiptRoutes(app, receiptMode, orders, verifier);
    registerOrderRoutes(app, orders, logger, verifier, undefined, receiptMode);
    await app.ready();
    setProfile('optional');
  });
  afterEach(async () => {
    await app.close();
    db.close();
  });

  describe('training mode switch', () => {
    it('starts off and available; an owner switches it on and the switch is recorded', async () => {
      expect(await mode()).toEqual({
        trainingMode: false,
        trainingSuspended: false,
        trainingAvailable: true,
        complianceMode: 'optional',
        canChooseNonFiscal: true, // a non-obligor may always choose it
      });
      const res = await training(true);
      expect(res.statusCode).toBe(200);
      expect(res.json()).toMatchObject({ trainingMode: true, canChooseNonFiscal: true });
      const rows = db.prepare('SELECT * FROM fiscal_training_changes').all() as any[];
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({
        tenant_id: TENANT,
        location_id: LOCATION,
        employee_id: 'owner-1',
        device_id: 'dev-1',
        before_enabled: 0,
        after_enabled: 1,
      });
    });

    it('a waiter or manager without the owner permission cannot switch it, and nothing is recorded', async () => {
      const res = await training(true, as('w-1', ['pos.payments.take', 'settings.manage']));
      expect(res.statusCode).toBe(403);
      expect((await mode()).trainingMode).toBe(false);
      expect(count('SELECT COUNT(*) AS c FROM fiscal_training_changes')).toBe(0);
    });

    it('switching to the value it already has writes no second record', async () => {
      await training(true);
      await training(true);
      expect(count('SELECT COUNT(*) AS c FROM fiscal_training_changes')).toBe(1);
      await training(false);
      expect(count('SELECT COUNT(*) AS c FROM fiscal_training_changes')).toBe(2);
    });

    it('after a real fiscal receipt training is closed for good: 409 TRAINING_CLOSED, and it cannot be reopened', async () => {
      const id = newOrder();
      await pay(id, 480, 'fiscal');
      const issued = await invoice(id);
      expect(issued.statusCode).toBe(201);
      expect(issued.json().document.invoice_number).toBe('REAL-1');

      const res = await training(true);
      expect(res.statusCode).toBe(409);
      expect(res.json().code).toBe('TRAINING_CLOSED');
      expect(await mode()).toMatchObject({ trainingMode: false, trainingAvailable: false });
    });

    it('a mode that was on when the first real receipt appears is switched off, not left on', async () => {
      await training(true);
      db.prepare(
        `INSERT INTO fiscal_documents (id, tenant_id, location_id, order_id, invoice_type, transaction_type,
           total_amount_minor, invoice_number, status, receipt_kind)
         VALUES ('d-real', ?, ?, 'o-x', 'Normal', 'Sale', 100, 'REAL-9', 'succeeded', 'fiscal')`
      ).run(TENANT, LOCATION);
      expect(await mode()).toMatchObject({
        trainingMode: false,
        trainingAvailable: false,
        canChooseNonFiscal: true, // still true only because this location is a non-obligor
      });
      // Stays closed even if the evidence row were gone: the closing is its own record.
      db.prepare('DELETE FROM fiscal_documents').run();
      expect((await mode()).trainingAvailable).toBe(false);
    });

    it('a MOCK- or training document does not count as a real receipt', async () => {
      db.prepare(
        `INSERT INTO fiscal_documents (id, tenant_id, location_id, order_id, invoice_type, transaction_type,
           total_amount_minor, invoice_number, status, receipt_kind)
         VALUES ('d-m', ?, ?, 'o-m', 'Normal', 'Sale', 100, 'MOCK-1', 'succeeded', 'fiscal'),
                ('d-t', ?, ?, 'o-t', 'Normal', 'Sale', 100, 'MOCK-2', 'succeeded', 'training')`
      ).run(TENANT, LOCATION, TENANT, LOCATION);
      expect((await mode()).trainingAvailable).toBe(true);
    });
  });

  describe('closing a bill', () => {
    it('non-fiscal in training at an optional location closes the bill, issues nothing, and the answer says so', async () => {
      await training(true);
      const id = newOrder();
      const res = await pay(id, 480, 'non_fiscal');
      expect(res.statusCode).toBe(201);
      expect(res.json()).toMatchObject({ receiptKind: 'non_fiscal', trainingMode: false });
      expect(res.json().summary.closed).toBe(true);
      expect(count('SELECT COUNT(*) AS c FROM fiscal_documents')).toBe(0);
      expect(realPfrCalls).toBe(0);
    });

    it('a bill closed as non-fiscal cannot be fiscalised afterwards by POST /fiscal/invoices', async () => {
      await training(true);
      const id = newOrder();
      await pay(id, 480, 'non_fiscal');
      const res = await invoice(id);
      expect(res.statusCode).toBe(409);
      expect(res.json().code).toBe('ORDER_CLOSED_NON_FISCAL');
      expect(count('SELECT COUNT(*) AS c FROM fiscal_documents')).toBe(0);
    });

    it('a fiscal request in training comes back as training, and its document never reaches the real PFR', async () => {
      await training(true);
      const id = newOrder();
      const res = await pay(id, 480, 'fiscal');
      expect(res.json()).toMatchObject({ receiptKind: 'training', trainingMode: true });

      const issued = await invoice(id);
      expect(issued.statusCode).toBe(201);
      const doc = issued.json().document;
      expect(doc.receipt_kind).toBe('training');
      expect(doc.invoice_number).toMatch(/^MOCK-/);
      expect(realPfrCalls).toBe(0);
    });

    it('outside training a plain payment closes the bill as a real fiscal one', async () => {
      const id = newOrder();
      const res = await pay(id, 480);
      expect(res.json()).toMatchObject({ receiptKind: 'fiscal', trainingMode: false });
      const issued = await invoice(id);
      expect(issued.json().document).toMatchObject({
        receipt_kind: 'fiscal',
        invoice_number: 'REAL-1',
      });
      expect(realPfrCalls).toBe(1);
    });

    it('a required location (an obligor) may close non-fiscal while it is training', async () => {
      setProfile('required');
      await training(true);
      const res = await pay(newOrder(), 480, 'non_fiscal');
      expect(res.statusCode).toBe(201);
      expect(res.json().receiptKind).toBe('non_fiscal');
      expect(count('SELECT COUNT(*) AS c FROM fiscal_documents')).toBe(0);
      expect(realPfrCalls).toBe(0);
    });

    it('a required location outside training has NO way to close without fiscalising: 409, nothing written', async () => {
      setProfile('required');
      const id = newOrder();
      const res = await pay(id, 480, 'non_fiscal');
      expect(res.statusCode).toBe(409);
      expect(res.json().code).toBe('NON_FISCAL_NOT_ALLOWED');
      expect(count('SELECT COUNT(*) AS c FROM local_payments')).toBe(0);
      expect(count('SELECT COUNT(*) AS c FROM local_orders WHERE closed_at IS NOT NULL')).toBe(0);
      expect((await mode()).canChooseNonFiscal).toBe(false);
    });

    it('a required location loses the choice for good with its first real receipt, even if training was on', async () => {
      setProfile('required');
      await training(true);
      db.prepare(
        `INSERT INTO fiscal_documents (id, tenant_id, location_id, order_id, invoice_type, transaction_type,
           total_amount_minor, invoice_number, status, receipt_kind)
         VALUES ('d-real', ?, ?, 'o-x', 'Normal', 'Sale', 100, 'REAL-9', 'succeeded', 'fiscal')`
      ).run(TENANT, LOCATION);
      const res = await pay(newOrder(), 480, 'non_fiscal');
      expect(res.statusCode).toBe(409);
      expect(res.json().code).toBe('NON_FISCAL_NOT_ALLOWED');
      expect(count('SELECT COUNT(*) AS c FROM local_payments')).toBe(0);
      expect((await training(true)).statusCode).toBe(409); // and training cannot be switched back on
    });

    it('an optional location (a non-obligor) may close non-fiscal outside training, and fiscal stays available', async () => {
      const nonFiscal = await pay(newOrder(), 480, 'non_fiscal');
      expect(nonFiscal.statusCode).toBe(201);
      expect(nonFiscal.json()).toMatchObject({ receiptKind: 'non_fiscal', trainingMode: false });
      expect(count('SELECT COUNT(*) AS c FROM fiscal_documents')).toBe(0);

      const fiscalId = newOrder();
      expect((await pay(fiscalId, 480, 'fiscal')).json().receiptKind).toBe('fiscal');
      expect((await invoice(fiscalId)).json().document.invoice_number).toBe('REAL-1');
    });

    it('a location with no profile is treated as required: non-fiscal only while training', async () => {
      db.prepare('DELETE FROM fiscal_profiles').run();
      expect((await mode()).complianceMode).toBe('required');
      expect((await pay(newOrder(), 480, 'non_fiscal')).statusCode).toBe(409);
      await training(true);
      expect((await pay(newOrder(), 480, 'non_fiscal')).statusCode).toBe(201);
    });

    it('non-fiscal asked on a part-payment is a 400 and nothing is written; fiscal on a part-payment is ignored', async () => {
      await training(true);
      const id = newOrder(480);
      const bad = await pay(id, 200, 'non_fiscal');
      expect(bad.statusCode).toBe(400);
      expect(bad.json().code).toBe('RECEIPT_KIND_NOT_ON_CLOSING_PAYMENT');
      expect(count('SELECT COUNT(*) AS c FROM local_payments')).toBe(0);

      const part = await pay(id, 200, 'fiscal');
      expect(part.statusCode).toBe(201);
      expect(part.json().receiptKind).toBeNull();
      // The closing payment decides: the first part was 'fiscal', the last is non-fiscal.
      const last = await pay(id, 280, 'non_fiscal');
      expect(last.statusCode).toBe(201);
      expect(last.json().receiptKind).toBe('non_fiscal');
    });

    it('a bill that already has a fiscal document cannot be closed as non-fiscal', async () => {
      await training(true);
      const id = newOrder();
      await pay(id, 200);
      expect((await invoice(id)).statusCode).toBeLessThan(300);
      const res = await pay(id, 280, 'non_fiscal');
      expect(res.statusCode).toBe(409);
      expect(res.json().code).toBe('NON_FISCAL_NOT_ALLOWED');
    });

    it('a refused choice leaves the payment unrecorded, so a retry with the fiscal choice still closes it', async () => {
      setProfile('required');
      const id = newOrder();
      expect((await pay(id, 480, 'non_fiscal')).statusCode).toBe(409);
      const retry = await pay(id, 480, 'fiscal');
      expect(retry.statusCode).toBe(201);
      expect(retry.json().receiptKind).toBe('fiscal');
    });
  });

  describe('GET /orders/:id/payments carries the closing receipt kind', () => {
    const read = async (id: string) =>
      (await app.inject({ method: 'GET', url: `/orders/${id}/payments`, headers: device })).json();

    it('null while open, then the kind the bill was closed with, readable by any till', async () => {
      const open = newOrder(480);
      await pay(open, 200); // part-payment: still open
      expect(await read(open)).toMatchObject({ closed: false, receiptKind: null });

      const real = newOrder();
      await pay(real, 480);
      expect(await read(real)).toMatchObject({ closed: true, receiptKind: 'fiscal' });

      const nonFiscal = newOrder();
      await pay(nonFiscal, 480, 'non_fiscal'); // the location is a non-obligor
      expect(await read(nonFiscal)).toMatchObject({ closed: true, receiptKind: 'non_fiscal' });

      await training(true);
      const trained = newOrder();
      await pay(trained, 480);
      expect(await read(trained)).toMatchObject({ closed: true, receiptKind: 'training' });
      // Switching training off afterwards does not rewrite what the bill was.
      await training(false);
      expect(await read(trained)).toMatchObject({ receiptKind: 'training' });
    });
  });

  describe('pro-forma', () => {
    it('shows the bill with the money in one reading, closes nothing, calls no PFR, and records who printed it', async () => {
      const id = newOrder(480);
      await pay(id, 200);
      const res = await app.inject({
        method: 'POST',
        url: '/fiscal/proforma',
        headers: device,
        payload: { orderId: id },
      });
      expect(res.statusCode).toBe(200);
      expect(res.json()).toMatchObject({
        receiptKind: 'proforma',
        title: 'NIJE FISKALNI RAČUN',
        currency: 'RSD',
        totalMinor: 480,
        paidMinor: 200,
        remainingMinor: 280,
        closed: false,
        items: [{ name: 'Kafa', quantity: 1, unitPriceMinor: 480, lineTotalMinor: 480 }],
      });
      expect(typeof res.json().issuedAt).toBe('string');
      expect(count('SELECT COUNT(*) AS c FROM fiscal_documents')).toBe(0);
      expect(count('SELECT COUNT(*) AS c FROM local_orders WHERE closed_at IS NOT NULL')).toBe(0);
      expect(realPfrCalls).toBe(0);
      expect(db.prepare('SELECT * FROM fiscal_proforma_prints').all()).toMatchObject([
        { order_id: id, device_id: 'dev-1', total_minor: 480, paid_minor: 200 },
      ]);
    });

    it('a closed bill answers 409 ORDER_CLOSED and no pro-forma record', async () => {
      const id = newOrder(480);
      await pay(id, 480);
      const res = await app.inject({
        method: 'POST',
        url: '/fiscal/proforma',
        headers: device,
        payload: { orderId: id },
      });
      expect(res.statusCode).toBe(409);
      expect(res.json().code).toBe('ORDER_CLOSED');
      expect(count('SELECT COUNT(*) AS c FROM fiscal_proforma_prints')).toBe(0);
    });

    it('an unknown order, or one of another tenant, is a 404', async () => {
      const other = randomUUID();
      orders.createOrder({
        id: other,
        tenantId: 'someone-else',
        locationId: LOCATION,
        type: 'dine_in',
        currency: 'RSD',
        businessDate: '2026-12-28',
      });
      for (const orderId of ['nope', other]) {
        const res = await app.inject({
          method: 'POST',
          url: '/fiscal/proforma',
          headers: device,
          payload: { orderId },
        });
        expect(res.statusCode).toBe(404);
      }
    });
  });

  describe('follow-ups of a training document', () => {
    it('a copy of a training document stays training and never reaches the real PFR, even after training is switched off', async () => {
      await training(true);
      const id = newOrder();
      await pay(id, 480);
      const original = (await invoice(id)).json().document;
      await training(false);

      const copy = fiscal.getById(original.id)!;
      expect(copy.receipt_kind).toBe('training');
      const made = await fiscal.copy({ tenantId: TENANT, locationId: LOCATION }, original.id, {
        employeeId: 'e-1',
        assertion: 'a',
      } as any);
      expect(made.kind).toBe('document');
      if (made.kind === 'document') expect(made.document.receipt_kind).toBe('training');
      const refund = await fiscal.refund({ tenantId: TENANT, locationId: LOCATION }, original.id, {
        employeeId: 'e-1',
        assertion: 'a',
      });
      expect(refund.kind).toBe('document');
      if (refund.kind === 'document') expect(refund.document.receipt_kind).toBe('training');
      await fiscal.tick();
      expect(realPfrCalls).toBe(0);
    });
  });

  describe('the Training invoice type belongs to training bills only', () => {
    const trainingInvoice = (orderId: string) =>
      app.inject({
        method: 'POST',
        url: '/fiscal/invoices',
        headers: device,
        payload: {
          orderId,
          invoiceType: 'Training',
          totalAmountMinor: 480,
          items: [
            {
              name: 'Kafa',
              taxLabel: 'Đ',
              totalAmountMinor: 480,
              unitPriceMinor: 480,
              quantity: 1,
            },
          ],
          payments: [{ amountMinor: 480, paymentType: 'Cash' }],
        },
      });

    it('a real bill asked for as a Training invoice is refused and leaves no document', async () => {
      const id = newOrder();
      await pay(id, 480);
      expect((await mode()).trainingMode).toBe(false);
      const res = await trainingInvoice(id);
      expect(res.statusCode).toBe(409);
      expect(res.json().code).toBe('TRAINING_TYPE_REFUSED');
      expect(count('SELECT COUNT(*) AS c FROM fiscal_documents')).toBe(0);
      expect(realPfrCalls).toBe(0);
    });

    it('a real bill sent as a Proforma invoice is refused: a pro-forma is made only by /fiscal/proforma', async () => {
      const id = newOrder();
      await pay(id, 480);
      const res = await app.inject({
        method: 'POST',
        url: '/fiscal/invoices',
        headers: device,
        payload: {
          orderId: id,
          invoiceType: 'Proforma',
          totalAmountMinor: 480,
          items: [
            {
              name: 'Kafa',
              taxLabel: 'Đ',
              totalAmountMinor: 480,
              unitPriceMinor: 480,
              quantity: 1,
            },
          ],
          payments: [{ amountMinor: 480, paymentType: 'Cash' }],
        },
      });
      expect(res.statusCode).toBe(409);
      expect(res.json().code).toBe('USE_PROFORMA_ROUTE');
      expect(count('SELECT COUNT(*) AS c FROM fiscal_documents')).toBe(0);
      expect(realPfrCalls).toBe(0);
    });

    it('an open bill while training is off is refused the same way', async () => {
      const res = await trainingInvoice(newOrder());
      expect(res.statusCode).toBe(409);
      expect(count('SELECT COUNT(*) AS c FROM fiscal_documents')).toBe(0);
    });

    it('a bill closed in training may still be issued as a Training invoice, as a training document', async () => {
      await training(true);
      const id = newOrder();
      await pay(id, 480);
      const res = await trainingInvoice(id);
      expect(res.statusCode).toBeLessThan(300);
      expect(res.json().document.receipt_kind).toBe('training');
      expect(realPfrCalls).toBe(0);
    });
  });

  describe('the kind follows the bill, not the mode the location is in now', () => {
    it('a bill closed in training is still a training receipt after training is switched off: mock, never the real PFR', async () => {
      await training(true);
      const id = newOrder();
      expect((await pay(id, 480)).json().receiptKind).toBe('training');
      await training(false);
      const doc = (await invoice(id)).json().document;
      expect(doc.receipt_kind).toBe('training');
      expect(doc.invoice_number).toMatch(/^MOCK-/);
      expect(realPfrCalls).toBe(0);
    });

    it('a bill closed as a real one stays real when training is switched on afterwards: the real PFR gets it', async () => {
      const id = newOrder();
      expect((await pay(id, 480)).json().receiptKind).toBe('fiscal');
      expect((await training(true)).statusCode).toBe(200);
      const doc = (await invoice(id)).json().document;
      expect(doc.receipt_kind).toBe('fiscal');
      expect(doc.invoice_number).toBe('REAL-1');
      expect(realPfrCalls).toBe(1);
    });

    const insertDoc = (id: string, status: string, kind: string) =>
      db
        .prepare(
          `INSERT INTO fiscal_documents (id, tenant_id, location_id, order_id, invoice_type, transaction_type,
             total_amount_minor, status, receipt_kind)
           VALUES (?, ?, ?, ?, 'Normal', 'Sale', 100, ?, ?)`
        )
        .run(id, TENANT, LOCATION, `o-${id}`, status, kind);

    it('a real receipt still waiting for the PFR blocks switching training on (409 REAL_RECEIPT_PENDING); a training one does not', async () => {
      insertDoc('d-wait', 'failed_retryable', 'fiscal');
      const res = await training(true);
      expect(res.statusCode).toBe(409);
      expect(res.json().code).toBe('REAL_RECEIPT_PENDING');
      expect((await mode()).trainingMode).toBe(false);

      db.prepare(`UPDATE fiscal_documents SET receipt_kind = 'training', status = 'pending'`).run();
      expect((await training(true)).statusCode).toBe(200);
    });

    it('a real sale that gave up (failed_terminal, also one parked for a PFR check) blocks it too; a given-up storno does not', async () => {
      insertDoc('d-given-up', 'failed_terminal', 'fiscal');
      db.prepare(
        `UPDATE fiscal_documents SET last_error = 'PAYMENT_VOIDED_CHECK_PFR: proverite u PFR-u'`
      ).run();
      const res = await training(true);
      expect(res.statusCode).toBe(409);
      expect(res.json().code).toBe('REAL_RECEIPT_PENDING');

      db.prepare(`UPDATE fiscal_documents SET transaction_type = 'Refund'`).run();
      expect((await training(true)).statusCode).toBe(200);
    });

    it('a real document that starts waiting AFTER training was switched on suspends training: new bills close as real', async () => {
      expect((await training(true)).statusCode).toBe(200);
      expect((await mode()).trainingMode).toBe(true);
      // The bill was closed as real before training went on; its document is only issued now.
      insertDoc('d-late', 'failed_retryable', 'fiscal');
      expect(await mode()).toMatchObject({ trainingMode: false, trainingSuspended: true });
      expect((await pay(newOrder(), 480)).json().receiptKind).toBe('fiscal');
      // Suspended, not closed: once that document is settled without a PFR number, training is back.
      db.prepare(`UPDATE fiscal_documents SET status = 'succeeded'`).run();
      expect(await mode()).toMatchObject({ trainingMode: true, trainingSuspended: false });
    });

    it('an obligor cannot use that gap to close non-fiscal: with a given-up real sale training stays off and non_fiscal is refused', async () => {
      setProfile('required');
      insertDoc('d-given-up', 'failed_terminal', 'fiscal');
      expect((await training(true)).statusCode).toBe(409);
      const res = await pay(newOrder(), 480, 'non_fiscal');
      expect(res.statusCode).toBe(409);
      expect(res.json().code).toBe('NON_FISCAL_NOT_ALLOWED');
    });
  });

  describe('a training document does not stand in for the real receipt of the same bill', () => {
    const docsOf = (orderId: string) =>
      db
        .prepare(
          `SELECT receipt_kind AS kind, invoice_number AS n FROM fiscal_documents
            WHERE order_id = ? ORDER BY created_at, rowid`
        )
        .all(orderId) as Array<{ kind: string; n: string }>;

    it('training on, invoice for the open bill, training off, closed as real: the second invoice reaches the real PFR', async () => {
      await training(true);
      const id = newOrder();
      const first = (await invoice(id)).json().document;
      expect(first).toMatchObject({ receipt_kind: 'training' });
      expect(realPfrCalls).toBe(0);

      await training(false);
      expect((await pay(id, 480)).json().receiptKind).toBe('fiscal');
      const second = (await invoice(id)).json().document;
      expect(second).toMatchObject({ receipt_kind: 'fiscal', invoice_number: 'REAL-1' });
      expect(second.id).not.toBe(first.id);
      expect(realPfrCalls).toBe(1);
      expect(docsOf(id).map((d) => d.kind)).toEqual(['training', 'fiscal']);

      // And it stays idempotent per kind: the same call again returns the real one, no new PFR call.
      const again = (await invoice(id)).json().document;
      expect(again.id).toBe(second.id);
      expect(realPfrCalls).toBe(1);
    });

    it('the other way: a bill closed as training keeps returning its training document, never the real PFR', async () => {
      await training(true);
      const id = newOrder();
      await pay(id, 480);
      const a = (await invoice(id)).json().document;
      await training(false);
      const b = (await invoice(id)).json().document;
      expect(b.id).toBe(a.id);
      expect(b.receipt_kind).toBe('training');
      expect(realPfrCalls).toBe(0);
    });
  });

  describe('the payment events tell the cloud what the closing was', () => {
    const paymentEvents = (orderId: string) =>
      (
        db
          .prepare(
            `SELECT payload FROM outbox WHERE event_type = 'order.payment_recorded.offline'
                AND aggregate_id = ? ORDER BY rowid`
          )
          .all(orderId) as Array<{ payload: string }>
      ).map((r) => JSON.parse(r.payload));

    it('only the closing payment carries receiptKind: fiscal, training or non_fiscal; part-payments carry none', async () => {
      const split = newOrder(480);
      await pay(split, 200);
      await pay(split, 280);
      const [part, closing] = paymentEvents(split);
      expect(part).not.toHaveProperty('receiptKind');
      expect(closing).toMatchObject({ receiptKind: 'fiscal' });

      const nonFiscal = newOrder();
      await pay(nonFiscal, 480, 'non_fiscal');
      expect(paymentEvents(nonFiscal)[0]).toMatchObject({ receiptKind: 'non_fiscal' });

      await training(true);
      const trained = newOrder();
      await pay(trained, 480);
      expect(paymentEvents(trained)[0]).toMatchObject({ receiptKind: 'training' });
    });
  });

  describe('what a training document sends to the cloud', () => {
    const fiscalEvents = () =>
      db
        .prepare(`SELECT event_type FROM outbox WHERE aggregate_type = 'fiscal_document'`)
        .all() as Array<{ event_type: string }>;

    it('a training receipt sends no fiscal event; a real one sends fiscal.document.created', async () => {
      await training(true);
      const t = newOrder();
      await pay(t, 480);
      expect((await invoice(t)).json().document.receipt_kind).toBe('training');
      expect(fiscalEvents()).toEqual([]);

      await training(false);
      const r = newOrder();
      await pay(r, 480);
      expect((await invoice(r)).json().document.receipt_kind).toBe('fiscal');
      expect(fiscalEvents()).toEqual([{ event_type: 'fiscal.document.created' }]);
    });

    it('a training receipt that gave up sends no fiscal.document.failed either', async () => {
      // No stored request: the worker fails it terminally, which is the path that emits the event.
      db.prepare(
        `INSERT INTO fiscal_documents (id, tenant_id, location_id, order_id, invoice_type, transaction_type,
           total_amount_minor, status, receipt_kind)
         VALUES ('d-tf', ?, ?, 'o-tf', 'Normal', 'Sale', 100, 'pending', 'training'),
                ('d-rf', ?, ?, 'o-rf', 'Normal', 'Sale', 100, 'pending', 'fiscal')`
      ).run(TENANT, LOCATION, TENANT, LOCATION);
      await fiscal.tick();
      expect(db.prepare(`SELECT id, status FROM fiscal_documents ORDER BY id`).all()).toEqual([
        { id: 'd-rf', status: 'failed_terminal' },
        { id: 'd-tf', status: 'failed_terminal' },
      ]);
      const failed = db
        .prepare(
          `SELECT aggregate_id AS id FROM outbox WHERE event_type = 'fiscal.document.failed'`
        )
        .all();
      expect(failed).toEqual([{ id: 'd-rf' }]);
    });
  });

  describe('GET /fiscal/unfiscalized lists real bills closed but never fiscalised', () => {
    const age = (orderId: string, minutes: number) =>
      db
        .prepare(`UPDATE local_orders SET closed_at = datetime('now', ?) WHERE id = ?`)
        .run(`-${minutes} minutes`, orderId);
    const listed = async (query = '') =>
      (
        (
          await app.inject({ method: 'GET', url: `/fiscal/unfiscalized${query}`, headers: device })
        ).json().bills as Array<{ orderId: string; totalMinor: number }>
      ).map((b) => b.orderId);

    it('lists a bill closed as real with no document once it is older than the window, and drops it when fiscalised', async () => {
      const id = newOrder();
      await pay(id, 480); // closed as fiscal; the till "crashes" before POST /fiscal/invoices
      expect(await listed()).toEqual([]); // fresh: the till may still be on its way
      age(id, 10);
      const res = await app.inject({ method: 'GET', url: '/fiscal/unfiscalized', headers: device });
      expect(res.json().bills).toEqual([
        { orderId: id, tableId: null, closedAt: expect.any(String), totalMinor: 480 },
      ]);
      expect(await listed('?olderThanMinutes=60')).toEqual([]); // the window is the caller's
      expect((await invoice(id)).statusCode).toBe(201);
      expect(await listed()).toEqual([]);
      expect(realPfrCalls).toBe(1); // listing issued nothing; the one call is the till's own
    });

    it('a document in any state counts as fiscalised, a waiting one included (the queue banner shows it)', async () => {
      const id = newOrder();
      await pay(id, 480);
      age(id, 10);
      db.prepare(
        `INSERT INTO fiscal_documents (id, tenant_id, location_id, order_id, invoice_type, transaction_type, total_amount_minor, status, receipt_kind)
         VALUES ('d-w', ?, ?, ?, 'Normal', 'Sale', 480, 'failed_retryable', 'fiscal')`
      ).run(TENANT, LOCATION, id);
      expect(await listed()).toEqual([]);
    });

    it('training, non-fiscal and open bills are never listed', async () => {
      const real = newOrder();
      await pay(real, 480);
      age(real, 10);
      await training(true);
      const trained = newOrder();
      await pay(trained, 480);
      age(trained, 10);
      const nonFiscal = newOrder();
      await pay(nonFiscal, 480, 'non_fiscal');
      age(nonFiscal, 10);
      newOrder(); // open
      expect(await listed()).toEqual([real]);
    });

    it('another location, or another tenant, never sees this location bills', async () => {
      const id = newOrder();
      await pay(id, 480);
      age(id, 10);
      expect(await listed()).toEqual([id]);
      db.prepare(`UPDATE local_orders SET location_id = 'loc-elsewhere' WHERE id = ?`).run(id);
      expect(await listed()).toEqual([]);
      db.prepare(
        `UPDATE local_orders SET location_id = ?, tenant_id = 'tenant-elsewhere' WHERE id = ?`
      ).run(LOCATION, id);
      expect(await listed()).toEqual([]);
      db.prepare(`UPDATE local_orders SET tenant_id = ? WHERE id = ?`).run(TENANT, id);
      expect(await listed()).toEqual([id]);
    });

    it('a bill closed before receipt_kind existed (NULL) is not listed: it may have been rung up by hand', async () => {
      const id = newOrder();
      await pay(id, 480);
      age(id, 10);
      db.prepare(`UPDATE local_orders SET receipt_kind = NULL WHERE id = ?`).run(id);
      expect(await listed()).toEqual([]);
    });
  });

  describe('a void of an item that settles the bill closes it WITH a receipt kind', () => {
    const clerk = () => as('clerk-1', ['orders.add_item']);
    /** A bill of two lines, 200 + 280, with 200 paid on account. */
    function halfPaid() {
      const id = randomUUID();
      orders.createOrder({
        id,
        tenantId: TENANT,
        locationId: LOCATION,
        type: 'dine_in',
        currency: 'RSD',
        businessDate: '2026-12-28',
      });
      const a = randomUUID();
      const b = randomUUID();
      orders.addItem(id, { id: a, productName: 'Kafa', quantity: 1, unitPriceMinor: 200 });
      orders.addItem(id, { id: b, productName: 'Kolač', quantity: 1, unitPriceMinor: 280 });
      return { id, b, pay: () => pay(id, 200) };
    }
    const voidItem = (orderId: string, itemId: string) =>
      app.inject({
        method: 'POST',
        url: `/orders/${orderId}/items/${itemId}/void`,
        headers: clerk(),
        payload: {},
      });
    const kindOf = (orderId: string) =>
      db
        .prepare('SELECT closed_at AS c, receipt_kind AS k FROM local_orders WHERE id = ?')
        .get(orderId) as {
        c: string | null;
        k: string | null;
      };

    it('outside training it is stamped fiscal, so it is fiscalised like any real bill', async () => {
      const bill = halfPaid();
      await bill.pay();
      expect((await voidItem(bill.id, bill.b)).statusCode).toBe(200);
      expect(kindOf(bill.id)).toMatchObject({ k: 'fiscal' });
      expect(kindOf(bill.id).c).not.toBeNull();
    });

    it('in training it is stamped training, and it can never become non-fiscal this way', async () => {
      await training(true);
      const bill = halfPaid();
      await bill.pay();
      expect((await voidItem(bill.id, bill.b)).statusCode).toBe(200);
      expect(kindOf(bill.id)).toMatchObject({ k: 'training' });
    });

    const voidEvents = () =>
      (
        db
          .prepare(`SELECT payload FROM outbox WHERE event_type = 'order.item_voided.offline'`)
          .all() as Array<{ payload: string }>
      ).map((r) => JSON.parse(r.payload));

    it('the item-void event carries the kind only when that void closed the bill', async () => {
      const closing = halfPaid();
      await closing.pay();
      await voidItem(closing.id, closing.b);
      const open = halfPaid(); // nothing paid: the void leaves it open
      await voidItem(open.id, open.b);
      const byOrder = new Map(voidEvents().map((e) => [e.clientOrderId, e]));
      expect(byOrder.get(closing.id)).toMatchObject({ receiptKind: 'fiscal' });
      expect(byOrder.get(open.id)).not.toHaveProperty('receiptKind');
    });

    it('a void that does not settle the bill leaves it open with no kind', async () => {
      const bill = halfPaid(); // nothing paid yet: voiding the 280 line leaves 200 due
      expect((await voidItem(bill.id, bill.b)).statusCode).toBe(200);
      expect(kindOf(bill.id)).toEqual({ c: null, k: null });
    });

    /**
     * Every way this gateway can close a bill, tried by an obligor outside training who asks for a
     * non-fiscal one wherever the request allows it to ask. Closing paths in the code: recordPayment
     * (single, split part, split last, a replay of the closing payment) and voidItem (settles the
     * bill); adoptFromCloud closes nothing, the payment after it is an ordinary recordPayment.
     */
    it('an obligor outside training cannot close a bill without it being a real fiscal one, by any path', async () => {
      setProfile('required');
      const payAs = (orderId: string, id: string, amount: number, kind?: string) =>
        app.inject({
          method: 'POST',
          url: `/orders/${orderId}/payments`,
          headers: device,
          payload: { id, amountMinor: amount, ...(kind ? { receiptKind: kind } : {}) },
        });
      const open = (o: string) =>
        db.prepare('SELECT closed_at AS c FROM local_orders WHERE id = ?').get(o) as {
          c: string | null;
        };
      const paymentRows = (o: string) =>
        count('SELECT COUNT(*) AS c FROM local_payments WHERE local_order_id = ?', o);
      const outboxRows = () =>
        count(
          `SELECT COUNT(*) AS c FROM outbox WHERE event_type = 'order.payment_recorded.offline'`
        );

      // 1. A single payment that closes: non-fiscal refused, nothing written, bill open.
      const single = newOrder();
      const before = outboxRows();
      const refused = await payAs(single, randomUUID(), 480, 'non_fiscal');
      expect(refused.statusCode).toBe(409);
      expect(refused.json().code).toBe('NON_FISCAL_NOT_ALLOWED');
      expect([paymentRows(single), outboxRows() - before, open(single).c]).toEqual([0, 0, null]);
      expect((await payAs(single, randomUUID(), 480)).json().receiptKind).toBe('fiscal');

      // 2. A split: a part-payment cannot carry the choice at all, and the last one is refused too.
      const split = newOrder();
      expect((await payAs(split, randomUUID(), 200, 'non_fiscal')).json().code).toBe(
        'RECEIPT_KIND_NOT_ON_CLOSING_PAYMENT'
      );
      expect(paymentRows(split)).toBe(0);
      await payAs(split, randomUUID(), 200);
      expect((await payAs(split, randomUUID(), 280, 'non_fiscal')).statusCode).toBe(409);
      expect(open(split).c).toBeNull();
      const lastId = randomUUID();
      expect((await payAs(split, lastId, 280)).json().receiptKind).toBe('fiscal');

      // 3. A replay (offline retry) of the closing payment cannot turn the closed bill non-fiscal.
      const replay = await payAs(split, lastId, 280, 'non_fiscal');
      expect(replay.statusCode).toBe(201);
      expect(replay.json().receiptKind).toBe('fiscal');
      expect(paymentRows(split)).toBe(2);

      // 4. Training switched on afterwards does not change what is already closed, nor re-open it.
      await training(true);
      expect((await payAs(split, lastId, 280, 'non_fiscal')).json().receiptKind).toBe('fiscal');
      await training(false);

      // 5. A void that settles the bill closes it as fiscal; there is no way to ask for another kind.
      const bill = halfPaid();
      await bill.pay();
      expect((await voidItem(bill.id, bill.b)).statusCode).toBe(200);
      expect(kindOf(bill.id).k).toBe('fiscal');

      // The invariant over everything above: no closed bill is anything but real fiscal.
      expect(
        count(
          `SELECT COUNT(*) AS c FROM local_orders
            WHERE closed_at IS NOT NULL AND COALESCE(receipt_kind, '') != 'fiscal'`
        )
      ).toBe(0);
      expect(
        count(`SELECT COUNT(*) AS c FROM local_orders WHERE closed_at IS NOT NULL`)
      ).toBeGreaterThanOrEqual(3);
    });
  });
});
