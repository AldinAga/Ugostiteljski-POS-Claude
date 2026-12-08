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
import { registerFiscalRoutes } from './fiscal-routes.js';
import { FiscalizationService } from './fiscalization.service.js';
import {
  FiscalProviderError,
  type FiscalInvoiceRequest,
  type FiscalizationProvider,
} from './types.js';

/**
 * Till flows on the gateway (Refund, Copy, Advance, failed event). Every test goes through the
 * HTTP routes with a real SQLite schema; only the PFR is replaced by a counting fake, so the
 * assertions on "how many fiscal documents the PFR was asked for" are about real behaviour.
 */

const TENANT = 'tenant-flows';
const LOCATION = 'loc-flows';

function makeLogger() {
  return { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } as any;
}

interface Harness {
  db: Database.Database;
  app: FastifyInstance;
  service: FiscalizationService;
  headers: Record<string, string>;
  /** Every request the fake PFR was asked to sign, in order. */
  requests: FiscalInvoiceRequest[];
  /** Next provider calls fail with this (consumed one per call); empty = succeed. */
  failures: FiscalProviderError[];
  /** When set, the fake PFR waits for this promise before answering (to hold a request in flight). */
  gate: { wait: Promise<void> | null };
  other: Record<string, string>;
  otherLocation: Record<string, string>;
}

function addDevice(db: Database.Database, id: string, tenant: string, location: string) {
  const credential = generateDeviceCredential();
  db.prepare(
    `INSERT INTO device (id, site_id, name, credential_hash, tenant_id, location_id, status)
     VALUES (?, 'site-flows', ?, ?, ?, ?, 'active')`
  ).run(id, id, sha256Hex(credential), tenant, location);
  db.prepare(
    `INSERT INTO fiscal_profiles (id, tenant_id, location_id, provider, active)
     VALUES (?, ?, ?, 'mock', 1)`
  ).run(`profile-${id}`, tenant, location);
  return { 'x-device-id': id, 'x-device-credential': credential };
}

function makeHarness(): Harness {
  const db = new Database(':memory:');
  db.pragma('foreign_keys = ON');
  runMigrations(db);
  const logger = makeLogger();
  const headers = addDevice(db, 'dev-main', TENANT, LOCATION);
  const other = addDevice(db, 'dev-other-tenant', 'tenant-other', LOCATION);
  const otherLocation = addDevice(db, 'dev-other-loc', TENANT, 'loc-other');

  const requests: FiscalInvoiceRequest[] = [];
  const failures: FiscalProviderError[] = [];
  const gate: { wait: Promise<void> | null } = { wait: null };
  let n = 0;
  const provider: FiscalizationProvider = {
    issueInvoice: async (_profile, request) => {
      requests.push(request);
      if (gate.wait) await gate.wait;
      const failure = failures.shift();
      if (failure) throw failure;
      n += 1;
      return {
        invoiceNumber: `REAL-${String(n).padStart(4, '0')}`,
        verificationUrl: 'https://example.invalid/v',
        qrCodeBase64: 'qr',
        signature: 'sig',
        taxItems: [],
        invoiceImageBase64: 'img',
        sdcDateTime: `2026-12-08T10:00:${String(n).padStart(2, '0')}.0000000+01:00`,
        totalAmount: 0,
      };
    },
  };
  const service = new FiscalizationService(db, logger, { provider });
  const app = Fastify();
  registerDeviceAuth(app, new DeviceAuthService(db, logger), logger);
  registerFiscalRoutes(app, service, logger);
  return { db, app, service, headers, requests, failures, gate, other, otherLocation };
}

function saleBody(orderId: string, extra: Record<string, unknown> = {}) {
  return {
    orderId,
    totalAmountMinor: 10000,
    items: [
      {
        name: 'Espreso',
        taxLabel: 'Đ',
        totalAmountMinor: 10000,
        unitPriceMinor: 5000,
        quantity: 2,
      },
    ],
    payments: [{ amountMinor: 10000, paymentType: 'Cash' }],
    ...extra,
  };
}

describe('fiscal till flows (gateway)', () => {
  let h: Harness;
  beforeEach(() => {
    h = makeHarness();
  });
  afterEach(async () => {
    await h.app.close();
    h.db.close();
  });

  async function issue(body: Record<string, unknown>, headers = h.headers) {
    return h.app.inject({ method: 'POST', url: '/fiscal/invoices', headers, payload: body });
  }
  async function post(url: string, headers = h.headers) {
    return h.app.inject({ method: 'POST', url, headers });
  }
  function count(where = '1=1'): number {
    return (
      h.db.prepare(`SELECT COUNT(*) AS c FROM fiscal_documents WHERE ${where}`).get() as {
        c: number;
      }
    ).c;
  }
  async function sale(orderId = 'order-1') {
    const res = await issue(saleBody(orderId));
    expect(res.statusCode).toBe(201);
    return res.json().document as { id: string; invoice_number: string; sdc_date_time: string };
  }

  describe('GET /fiscal/invoices?orderId', () => {
    it('lists the order documents with refundedBy, never exposing the image or request payload', async () => {
      const original = await sale();
      const refund = (await post(`/fiscal/invoices/${original.id}/refund`)).json().document;

      const res = await h.app.inject({
        method: 'GET',
        url: '/fiscal/invoices?orderId=order-1',
        headers: h.headers,
      });
      expect(res.statusCode).toBe(200);
      const docs = res.json().documents as Array<Record<string, unknown>>;
      expect(docs.map((d) => d.id)).toEqual([original.id, refund.id]);
      expect(docs[0].refundedBy).toBe(refund.id);
      expect(docs[1].refundedBy).toBeNull();
      expect(docs[0]).not.toHaveProperty('invoice_image_base64');
      expect(docs[0]).not.toHaveProperty('request_payload');
    });

    it('does not report a refund that has not succeeded as refundedBy', async () => {
      const original = await sale();
      h.failures.push(new FiscalProviderError('PFR unreachable', true, 'NETWORK_ERROR'));
      const refund = await post(`/fiscal/invoices/${original.id}/refund`);
      expect(refund.statusCode).toBe(202);

      const docs = (
        await h.app.inject({
          method: 'GET',
          url: '/fiscal/invoices?orderId=order-1',
          headers: h.headers,
        })
      ).json().documents as Array<{ id: string; refundedBy: string | null }>;
      expect(docs.find((d) => d.id === original.id)?.refundedBy).toBeNull();
    });

    it('is tenant and location scoped: another tenant or location sees an empty list', async () => {
      await sale();
      for (const headers of [h.other, h.otherLocation]) {
        const res = await h.app.inject({
          method: 'GET',
          url: '/fiscal/invoices?orderId=order-1',
          headers,
        });
        expect(res.statusCode).toBe(200);
        expect(res.json().documents).toEqual([]);
      }
    });
  });

  describe('POST /fiscal/invoices/:id/refund', () => {
    it('issues a full Refund built from the stored original, referencing its number and time', async () => {
      const original = await sale();
      const res = await post(`/fiscal/invoices/${original.id}/refund`);

      expect(res.statusCode).toBe(201);
      const doc = res.json().document;
      expect(doc.transaction_type).toBe('Refund');
      expect(doc.invoice_type).toBe('Normal');
      expect(doc.order_id).toBe('order-1');
      expect(doc.total_amount_minor).toBe(10000);
      expect(doc.referent_document_number).toBe(original.invoice_number);
      const sent = h.requests[h.requests.length - 1] as any;
      expect(JSON.stringify(sent)).toContain(original.sdc_date_time);
      expect(JSON.stringify(sent)).toContain('Espreso');
    });

    it('answers a second Refund with 409 ALREADY_REFUNDED, not with the first refund as if new', async () => {
      const original = await sale();
      const first = (await post(`/fiscal/invoices/${original.id}/refund`)).json().document;
      const callsBefore = h.requests.length;

      const second = await post(`/fiscal/invoices/${original.id}/refund`);

      expect(second.statusCode).toBe(409);
      expect(second.json().code).toBe('ALREADY_REFUNDED');
      expect(second.json().refundedBy).toBe(first.id);
      expect(second.json().error).toContain('storniran');
      expect(count(`transaction_type = 'Refund'`)).toBe(1);
      expect(h.requests.length).toBe(callsBefore);
    });

    it('two concurrent Refunds produce exactly one Refund document and one PFR call', async () => {
      const original = await sale();
      const callsBefore = h.requests.length;
      let release!: () => void;
      h.gate.wait = new Promise<void>((r) => (release = r));

      const a = post(`/fiscal/invoices/${original.id}/refund`);
      const b = post(`/fiscal/invoices/${original.id}/refund`);
      // Let both requests reach the service while the first PFR call is still open.
      await new Promise((r) => setTimeout(r, 50));
      release();
      const results = await Promise.all([a, b]);

      expect(count(`transaction_type = 'Refund'`)).toBe(1);
      expect(h.requests.length - callsBefore).toBe(1);
      const codes = results.map((r) => r.statusCode).sort();
      // One request issued it (201); the other saw it in flight (202, same pending document) or,
      // had it finished first, was refused as already refunded (409). Never two successes.
      expect(codes.filter((c) => c === 201).length).toBe(1);
      expect(codes.every((c) => c === 201 || c === 202 || c === 409)).toBe(true);
    });

    it('returns the same pending document (202) when tapped again while the refund is retrying', async () => {
      const original = await sale();
      h.failures.push(new FiscalProviderError('PFR unreachable', true, 'NETWORK_ERROR'));
      const first = await post(`/fiscal/invoices/${original.id}/refund`);
      expect(first.statusCode).toBe(202);

      const again = await post(`/fiscal/invoices/${original.id}/refund`);

      expect(again.statusCode).toBe(202);
      expect(again.json().document.id).toBe(first.json().document.id);
      expect(again.json().document.status).not.toBe('succeeded');
      expect(count(`transaction_type = 'Refund'`)).toBe(1);
    });

    it('a terminally failed Refund is reported as REFUND_FAILED, never as success or a silent retry', async () => {
      const original = await sale();
      h.failures.push(new FiscalProviderError('Bad tax label', false, 'BAD_REQUEST', 400));
      const first = await post(`/fiscal/invoices/${original.id}/refund`);
      expect(first.json().document.status).toBe('failed_terminal');

      const again = await post(`/fiscal/invoices/${original.id}/refund`);

      expect(again.statusCode).toBe(409);
      expect(again.json().code).toBe('REFUND_FAILED');
      expect(count(`transaction_type = 'Refund'`)).toBe(1);
    });

    it('refuses a document that was never fiscalized (409 NOT_FISCALIZED) and creates nothing', async () => {
      h.failures.push(new FiscalProviderError('PFR unreachable', true, 'NETWORK_ERROR'));
      const pending = (await issue(saleBody('order-p'))).json().document;
      expect(pending.status).not.toBe('succeeded');

      const res = await post(`/fiscal/invoices/${pending.id}/refund`);

      expect(res.statusCode).toBe(409);
      expect(res.json().code).toBe('NOT_FISCALIZED');
      expect(count(`transaction_type = 'Refund'`)).toBe(0);
    });

    it('refuses a Copy or a Refund as the original (409 NOT_REFUNDABLE)', async () => {
      const original = await sale();
      const copy = (await post(`/fiscal/invoices/${original.id}/copy`)).json().document;
      const refund = (await post(`/fiscal/invoices/${original.id}/refund`)).json().document;
      for (const id of [copy.id, refund.id]) {
        const res = await post(`/fiscal/invoices/${id}/refund`);
        expect(res.statusCode).toBe(409);
        expect(res.json().code).toBe('NOT_REFUNDABLE');
      }
      expect(count(`transaction_type = 'Refund'`)).toBe(1);
    });

    it('404s for another tenant, another location and an unknown id, creating nothing', async () => {
      const original = await sale();
      const callsBefore = h.requests.length;
      for (const headers of [h.other, h.otherLocation]) {
        const res = await post(`/fiscal/invoices/${original.id}/refund`, headers);
        expect(res.statusCode).toBe(404);
      }
      expect((await post(`/fiscal/invoices/nope/refund`)).statusCode).toBe(404);
      expect(count(`transaction_type = 'Refund'`)).toBe(0);
      expect(h.requests.length).toBe(callsBefore);
    });

    it('can refund a succeeded Advance (storno of an unconsumed advance)', async () => {
      const advance = (await issue(saleBody('adv-1', { invoiceType: 'Advance' }))).json().document;
      expect(advance.status).toBe('succeeded');

      const res = await post(`/fiscal/invoices/${advance.id}/refund`);

      expect(res.statusCode).toBe(201);
      expect(res.json().document.invoice_type).toBe('Advance');
      expect(res.json().document.transaction_type).toBe('Refund');
      expect(res.json().document.referent_document_number).toBe(advance.invoice_number);
    });
  });

  describe('POST /fiscal/invoices/:id/copy', () => {
    it('issues a Copy referencing the original, from the stored items and payments', async () => {
      const original = await sale();
      const res = await post(`/fiscal/invoices/${original.id}/copy`);

      expect(res.statusCode).toBe(201);
      const doc = res.json().document;
      expect(doc.invoice_type).toBe('Copy');
      expect(doc.transaction_type).toBe('Sale');
      expect(doc.referent_document_number).toBe(original.invoice_number);
      expect(doc.order_id).toBe('order-1');
    });

    it('reuses an identical Copy requested within 30 s instead of fiscalizing twice', async () => {
      const original = await sale();
      const first = (await post(`/fiscal/invoices/${original.id}/copy`)).json().document;
      const callsBefore = h.requests.length;

      const second = await post(`/fiscal/invoices/${original.id}/copy`);

      expect(second.json().document.id).toBe(first.id);
      expect(count(`invoice_type = 'Copy'`)).toBe(1);
      expect(h.requests.length).toBe(callsBefore);
    });

    it('issues a new Copy once the previous one is older than the window', async () => {
      const original = await sale();
      await post(`/fiscal/invoices/${original.id}/copy`);
      h.db
        .prepare(
          `UPDATE fiscal_documents SET created_at = datetime('now', '-31 seconds') WHERE invoice_type = 'Copy'`
        )
        .run();

      const second = await post(`/fiscal/invoices/${original.id}/copy`);

      expect(second.statusCode).toBe(201);
      expect(count(`invoice_type = 'Copy'`)).toBe(2);
    });

    it('does not let a terminally failed Copy block the next one', async () => {
      const original = await sale();
      h.failures.push(new FiscalProviderError('Bad', false, 'BAD_REQUEST', 400));
      const failed = await post(`/fiscal/invoices/${original.id}/copy`);
      expect(failed.json().document.status).toBe('failed_terminal');

      const next = await post(`/fiscal/invoices/${original.id}/copy`);

      expect(next.statusCode).toBe(201);
      expect(count(`invoice_type = 'Copy'`)).toBe(2);
    });

    it('allows a Copy of a Refund but not of an Advance or of a Copy', async () => {
      const original = await sale();
      const refund = (await post(`/fiscal/invoices/${original.id}/refund`)).json().document;
      expect((await post(`/fiscal/invoices/${refund.id}/copy`)).statusCode).toBe(201);

      const advance = (await issue(saleBody('adv-2', { invoiceType: 'Advance' }))).json().document;
      const copyOfAdvance = await post(`/fiscal/invoices/${advance.id}/copy`);
      expect(copyOfAdvance.statusCode).toBe(409);
      expect(copyOfAdvance.json().code).toBe('COPY_NOT_ALLOWED');

      const copy = (await h.db
        .prepare(`SELECT id FROM fiscal_documents WHERE invoice_type = 'Copy'`)
        .get()) as { id: string };
      const copyOfCopy = await post(`/fiscal/invoices/${copy.id}/copy`);
      expect(copyOfCopy.statusCode).toBe(409);
      expect(copyOfCopy.json().code).toBe('COPY_NOT_ALLOWED');
    });

    it('refuses a Copy of a document that is not fiscalized yet (409 NOT_FISCALIZED)', async () => {
      h.failures.push(new FiscalProviderError('PFR unreachable', true, 'NETWORK_ERROR'));
      const pending = (await issue(saleBody('order-p2'))).json().document;
      const res = await post(`/fiscal/invoices/${pending.id}/copy`);
      expect(res.statusCode).toBe(409);
      expect(res.json().code).toBe('NOT_FISCALIZED');
      expect(count(`invoice_type = 'Copy'`)).toBe(0);
    });

    it('404s for another tenant and another location, creating nothing', async () => {
      const original = await sale();
      for (const headers of [h.other, h.otherLocation]) {
        expect((await post(`/fiscal/invoices/${original.id}/copy`, headers)).statusCode).toBe(404);
      }
      expect(count(`invoice_type = 'Copy'`)).toBe(0);
    });
  });

  describe('Advance does not collide with a later Normal Sale', () => {
    it('an Advance and the final Normal Sale of the same order are two separate documents', async () => {
      const advance = (await issue(saleBody('order-9', { invoiceType: 'Advance' }))).json()
        .document;
      const final = await issue(saleBody('order-9'));

      expect(final.statusCode).toBe(201);
      expect(final.json().document.id).not.toBe(advance.id);
      expect(final.json().document.invoice_type).toBe('Normal');
      expect(final.json().document.order_id).toBe('order-9');
      expect(count(`order_id IN ('order-9', 'advance:order-9')`)).toBe(2);
    });

    it('the same advance request sent twice returns the first advance (idempotent retry)', async () => {
      const a = (await issue(saleBody('adv-x', { invoiceType: 'Advance' }))).json().document;
      const b = (await issue(saleBody('adv-x', { invoiceType: 'Advance' }))).json().document;
      expect(b.id).toBe(a.id);
      expect(h.requests.length).toBe(1);
    });

    it('the order list shows the advance next to the final invoice', async () => {
      await issue(saleBody('order-10', { invoiceType: 'Advance' }));
      await issue(saleBody('order-10'));
      const docs = (
        await h.app.inject({
          method: 'GET',
          url: '/fiscal/invoices?orderId=order-10',
          headers: h.headers,
        })
      ).json().documents as Array<{ invoice_type: string }>;
      expect(docs.map((d) => d.invoice_type).sort()).toEqual(['Advance', 'Normal']);
    });
  });

  describe('fiscal.document.failed outbox event', () => {
    function failedEvents() {
      return h.db
        .prepare(`SELECT * FROM outbox WHERE event_type = 'fiscal.document.failed'`)
        .all() as Array<{ aggregate_type: string; aggregate_id: string; payload: string }>;
    }

    it('emits exactly one event, with the agreed payload, when a document fails terminally', async () => {
      h.failures.push(new FiscalProviderError('Bad tax label', false, 'BAD_REQUEST', 400));
      const doc = (await issue(saleBody('order-f'))).json().document;
      expect(doc.status).toBe('failed_terminal');

      const events = failedEvents();
      expect(events).toHaveLength(1);
      expect(events[0].aggregate_type).toBe('fiscal_document');
      expect(events[0].aggregate_id).toBe(doc.id);
      expect(JSON.parse(events[0].payload)).toEqual({
        id: doc.id,
        tenant_id: TENANT,
        location_id: LOCATION,
        order_id: 'order-f',
        invoice_type: 'Normal',
        transaction_type: 'Sale',
        total_amount_minor: 10000,
        referent_document_number: null,
        last_error: 'Bad tax label',
      });
      // A failed document is not a created one.
      expect(
        h.db
          .prepare(`SELECT COUNT(*) AS c FROM outbox WHERE event_type = 'fiscal.document.created'`)
          .get()
      ).toEqual({ c: 0 });
    });

    it('does not emit a second event when a terminal failure is recorded again for the same document', async () => {
      h.failures.push(new FiscalProviderError('Bad tax label', false, 'BAD_REQUEST', 400));
      const doc = (await issue(saleBody('order-f2'))).json().document;
      expect(failedEvents()).toHaveLength(1);

      // A racing worker tick and an in-flight request can both reach fail() for one document.
      (h.service as any).fail(doc.id, 9, 'again', false);

      expect(failedEvents()).toHaveLength(1);
      expect(h.service.getById(doc.id)?.last_error).toBe('Bad tax label');
    });

    it('emits nothing for a retryable failure, and still only one event when it later gives up', async () => {
      const failing = new FiscalizationService(h.db, makeLogger(), {
        provider: {
          issueInvoice: async () => {
            throw new FiscalProviderError('down', true, 'NETWORK_ERROR');
          },
        },
        maxAttempts: 2,
        baseBackoffMs: 1,
        maxBackoffMs: 1,
      });
      const doc = await failing.issue({
        tenantId: TENANT,
        locationId: LOCATION,
        orderId: 'order-r',
        totalAmountMinor: 100,
        items: [
          { name: 'X', taxLabel: 'Đ', totalAmountMinor: 100, unitPriceMinor: 100, quantity: 1 },
        ],
        payments: [{ amountMinor: 100, paymentType: 'Cash' }],
      });
      expect(doc.status).toBe('failed_retryable');
      expect(failedEvents()).toHaveLength(0);

      await new Promise((r) => setTimeout(r, 10));
      await failing.tick();
      expect(failing.getById(doc.id)?.status).toBe('failed_terminal');
      expect(failedEvents()).toHaveLength(1);

      await failing.tick();
      await failing.tick();
      expect(failedEvents()).toHaveLength(1);
    });
  });
});
