import Database from 'better-sqlite3';
import Fastify, { type FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { runMigrations, SCHEMA_VERSION } from '../../database/migrate.js';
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
import { HardLockManager, installHardLock, type HardLockState } from '../hard-lock.js';
import type { Config } from '../../config/index.js';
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
  /** Device credentials only: no employee. */
  headers: Record<string, string>;
  /** Device plus an assertion holding pos.payments.refund and pos.fiscal.copy (employee emp-1). */
  emp: Record<string, string>;
  keys: TestKeyPair;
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
    // A threshold no sale reaches: these flow tests are about refund mechanics, not approval. The
    // approval rules (threshold 0 is the production default) are in 'storno supervisor approval'.
    `INSERT INTO fiscal_profiles (id, tenant_id, location_id, provider, active, storno_approval_threshold_minor)
     VALUES (?, ?, ?, 'mock', 1, 2000000000)`
  ).run(`profile-${id}`, tenant, location);
  return { 'x-device-id': id, 'x-device-credential': credential };
}

function makeHarness(readLock: () => HardLockState): Harness {
  const db = new Database(':memory:');
  db.pragma('foreign_keys = ON');
  runMigrations(db);
  const logger = makeLogger();
  const keys = makeKeyPair();
  const withEmployee = (device: Record<string, string>, tenant: string) => ({
    ...device,
    'x-employee-assertion': makeAssertion(keys, {
      tenant_id: tenant,
      employee_id: 'emp-1',
      permissions: ['pos.payments.refund', 'pos.fiscal.copy'],
    }),
  });
  const headers = addDevice(db, 'dev-main', TENANT, LOCATION);
  const emp = withEmployee(headers, TENANT);
  const other = withEmployee(
    addDevice(db, 'dev-other-tenant', 'tenant-other', LOCATION),
    'tenant-other'
  );
  const otherLocation = withEmployee(addDevice(db, 'dev-other-loc', TENANT, 'loc-other'), TENANT);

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
  const lock = new HardLockManager(
    {} as Config,
    {
      licence: { evaluate: vi.fn() },
      clock: { isRollbackSuspected: () => false, getLastTrustedTime: () => null },
    },
    logger
  );
  vi.spyOn(lock, 'getHardLockState').mockImplementation(async () => readLock());
  installHardLock(app, lock);
  const verifier = new EmployeeAssertionVerifier({
    publicKey: keys.publicKey,
    now: () => new Date(),
    logger,
    observeIssuedAt: () => {},
  });
  registerFiscalRoutes(app, service, logger, verifier);
  return { db, app, service, headers, emp, keys, requests, failures, gate, other, otherLocation };
}

function addDeviceNoProfile(h: Harness): Record<string, string> {
  const credential = generateDeviceCredential();
  h.db
    .prepare(
      `INSERT INTO device (id, site_id, name, credential_hash, tenant_id, location_id, status)
       VALUES ('dev-noprofile', 'site-flows', 'dev-noprofile', ?, 'tenant-np', 'loc-np', 'active')`
    )
    .run(sha256Hex(credential));
  return { 'x-device-id': 'dev-noprofile', 'x-device-credential': credential };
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
  let lock: HardLockState;
  beforeEach(() => {
    lock = { isLocked: false, reason: 'OK', allowlistedActions: [] };
    h = makeHarness(() => lock);
  });
  afterEach(async () => {
    await h.app.close();
    h.db.close();
  });

  async function issue(body: Record<string, unknown>, headers = h.headers) {
    return h.app.inject({ method: 'POST', url: '/fiscal/invoices', headers, payload: body });
  }
  async function post(url: string, headers = h.emp) {
    return h.app.inject({ method: 'POST', url, headers });
  }
  function count(where = '1=1'): number {
    return (
      h.db.prepare(`SELECT COUNT(*) AS c FROM fiscal_documents WHERE ${where}`).get() as {
        c: number;
      }
    ).c;
  }
  async function sale(orderId = 'order-1', headers = h.headers) {
    const res = await issue(saleBody(orderId), headers);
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

  describe('GET /fiscal/invoices (recent, no orderId)', () => {
    const recent = (headers: Record<string, string>, query = '') =>
      h.app.inject({ method: 'GET', url: `/fiscal/invoices${query}`, headers });

    it('lists the location documents newest first, with refundedBy and no image or request payload', async () => {
      const a = await sale('order-a');
      const b = await sale('order-b');
      const refund = (await post(`/fiscal/invoices/${a.id}/refund`)).json().document;

      const res = await recent(h.headers);
      expect(res.statusCode).toBe(200);
      const docs = res.json().documents as Array<Record<string, unknown>>;
      expect(docs.map((d) => d.id)).toEqual([refund.id, b.id, a.id]);
      expect(docs.find((d) => d.id === a.id)?.refundedBy).toBe(refund.id);
      for (const d of docs) {
        expect(d).not.toHaveProperty('invoice_image_base64');
        expect(d).not.toHaveProperty('request_payload');
      }
    });

    it('is bounded: the limit caps the rows (newest kept) and an oversize limit is refused', async () => {
      await sale('order-a');
      await sale('order-b');
      const c = await sale('order-c');
      const docs = (await recent(h.headers, '?limit=1')).json().documents as Array<{ id: string }>;
      expect(docs.map((d) => d.id)).toEqual([c.id]);
      expect((await recent(h.headers, '?limit=101')).statusCode).toBe(400);
      expect((await recent(h.headers, '?limit=0')).statusCode).toBe(400);
    });

    it('never returns another tenant or another location documents', async () => {
      await sale('order-a');
      const own = (await recent(h.headers)).json().documents as unknown[];
      expect(own).toHaveLength(1);
      for (const headers of [h.other, h.otherLocation]) {
        const res = await recent(headers);
        expect(res.statusCode).toBe(200);
        expect(res.json().documents).toEqual([]);
      }
    });
  });

  describe('storno on a suspended till', () => {
    function suspend() {
      lock = {
        ...lock,
        isLocked: true,
        reasonCode: 'ENTITLEMENT_SUSPENDED',
        reason: 'Suspendovana',
      };
    }

    it('lists issued fiscal originals only for a refund-authorized employee of the location', async () => {
      const original = await sale();
      const training = await sale('training');
      h.db
        .prepare("UPDATE fiscal_documents SET receipt_kind = 'training' WHERE id = ?")
        .run(training.id);
      await sale('other-location', h.otherLocation);
      const list = (headers: Record<string, string>) =>
        h.app.inject({ method: 'GET', url: '/fiscal/storno-candidates', headers });

      suspend();
      expect(
        (await h.app.inject({ method: 'GET', url: '/fiscal/invoices', headers: h.emp })).statusCode
      ).toBe(423);
      expect((await list(h.headers)).statusCode).toBe(403);
      const copyOnly = makeAssertion(h.keys, {
        tenant_id: TENANT,
        employee_id: 'emp-1',
        permissions: ['pos.fiscal.copy'],
      });
      expect((await list({ ...h.headers, 'x-employee-assertion': copyOnly })).statusCode).toBe(403);
      expect((await list(h.emp)).json().documents.map((d: { id: string }) => d.id)).toEqual([
        original.id,
      ]);
      expect((await list(h.other)).json().documents).toEqual([]);
      expect(
        (await list(h.otherLocation)).json().documents.map((d: { order_id: string }) => d.order_id)
      ).toEqual(['other-location']);
    });

    it('issues a storno of a real receipt only after the required supervisor approval', async () => {
      const original = await sale();
      const training = await sale('training');
      h.db
        .prepare("UPDATE fiscal_documents SET receipt_kind = 'training' WHERE id = ?")
        .run(training.id);
      h.db.prepare('UPDATE fiscal_profiles SET storno_approval_threshold_minor = 0').run();
      suspend();
      const url = `/fiscal/invoices/${original.id}/refund`;
      const refused = await post(url);
      expect(refused.statusCode).toBe(403);
      expect(refused.json().code).toBe('APPROVAL_REQUIRED');
      const approved = (documentId: string) => ({
        ...h.emp,
        'x-approval-assertion': makeApproval(h.keys, {
          tenant_id: TENANT,
          approver_id: 'supervisor',
          requester_id: 'emp-1',
          document_id: documentId,
        }),
      });
      expect(
        (await post(`/fiscal/invoices/${training.id}/refund`, approved(training.id))).statusCode
      ).toBe(409);
      const result = await post(url, approved(original.id));
      expect(result.statusCode).toBe(201);
      expect(h.requests).toHaveLength(3);
      expect(h.requests.at(-1)?.referentDocumentNumber).toBe(original.invoice_number);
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

    it('a Refund that fails terminally is a 422 REFUND_FAILED with the reason, never 2xx', async () => {
      const original = await sale();
      h.failures.push(new FiscalProviderError('Bad tax label', false, 'BAD_REQUEST', 400));
      const first = await post(`/fiscal/invoices/${original.id}/refund`);

      expect(first.statusCode).toBe(422);
      expect(first.json().code).toBe('REFUND_FAILED');
      expect(first.json().document.status).toBe('failed_terminal');
      expect(first.json().document.last_error).toBe('Bad tax label');
    });

    it('a terminally failed Refund does not burn the slot: the next tap issues a new storno', async () => {
      const original = await sale();
      h.failures.push(new FiscalProviderError('Bad tax label', false, 'BAD_REQUEST', 400));
      const first = await post(`/fiscal/invoices/${original.id}/refund`);

      const again = await post(`/fiscal/invoices/${original.id}/refund`);

      expect(again.statusCode).toBe(201);
      expect(again.json().document.id).not.toBe(first.json().document.id);
      expect(count(`transaction_type = 'Refund'`)).toBe(2);
      // ...and once one succeeded, a third is refused again.
      expect((await post(`/fiscal/invoices/${original.id}/refund`)).json().code).toBe(
        'ALREADY_REFUNDED'
      );
    });

    it('refuses with 409 FISCAL_PROFILE_NOT_CONFIGURED before creating any document', async () => {
      const original = await sale();
      h.db.prepare('DELETE FROM fiscal_profiles WHERE tenant_id = ?').run(TENANT);

      const res = await post(`/fiscal/invoices/${original.id}/refund`);

      expect(res.statusCode).toBe(409);
      expect(res.json().code).toBe('FISCAL_PROFILE_NOT_CONFIGURED');
      expect(count(`transaction_type = 'Refund'`)).toBe(0);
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

    it('a still-retrying Copy is a duplicate whatever its age', async () => {
      const original = await sale();
      h.failures.push(new FiscalProviderError('PFR unreachable', true, 'NETWORK_ERROR'));
      const first = await post(`/fiscal/invoices/${original.id}/copy`);
      expect(first.statusCode).toBe(202);
      h.db
        .prepare(
          `UPDATE fiscal_documents SET created_at = datetime('now', '-31 seconds') WHERE invoice_type = 'Copy'`
        )
        .run();

      const second = await post(`/fiscal/invoices/${original.id}/copy`);

      expect(second.statusCode).toBe(202);
      expect(second.json().document.id).toBe(first.json().document.id);
      expect(count(`invoice_type = 'Copy'`)).toBe(1);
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
      expect(failed.statusCode).toBe(422);
      expect(failed.json().code).toBe('COPY_FAILED');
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

  describe('who may refund or copy (employee assertion)', () => {
    it('refuses refund and copy without an employee assertion (403 EMPLOYEE_REQUIRED), creating nothing', async () => {
      const original = await sale();
      const callsBefore = h.requests.length;
      for (const action of ['refund', 'copy']) {
        const res = await post(`/fiscal/invoices/${original.id}/${action}`, h.headers);
        expect(res.statusCode).toBe(403);
        expect(res.json().code).toBe('EMPLOYEE_REQUIRED');
      }
      expect(count()).toBe(1);
      expect(h.requests.length).toBe(callsBefore);
    });

    it('refund needs pos.payments.refund and copy needs pos.fiscal.copy (403 PERMISSION_DENIED)', async () => {
      const original = await sale();
      const only = (permissions: string[]) => ({
        ...h.headers,
        'x-employee-assertion': makeAssertion(h.keys, {
          tenant_id: TENANT,
          employee_id: 'emp-2',
          permissions,
        }),
      });
      const copyOnly = await post(
        `/fiscal/invoices/${original.id}/refund`,
        only(['pos.fiscal.copy'])
      );
      const refundOnly = await post(
        `/fiscal/invoices/${original.id}/copy`,
        only(['pos.payments.refund'])
      );
      expect(copyOnly.statusCode).toBe(403);
      expect(copyOnly.json().code).toBe('PERMISSION_DENIED');
      expect(refundOnly.statusCode).toBe(403);
      expect(refundOnly.json().code).toBe('PERMISSION_DENIED');
      expect(count()).toBe(1);
    });

    it('records the asserted employee on the document, as its cashier and in the created event', async () => {
      const original = await sale();
      const refund = (await post(`/fiscal/invoices/${original.id}/refund`)).json().document;

      expect(refund.employee_id).toBe('emp-1');
      expect(refund.employee_assertion).toBeTruthy();
      const stored = h.db
        .prepare('SELECT request_payload FROM fiscal_documents WHERE id = ?')
        .get(refund.id) as { request_payload: string };
      expect(JSON.parse(stored.request_payload).cashier).toBe('emp-1');
      const event = h.db
        .prepare(
          `SELECT payload FROM outbox WHERE event_type = 'fiscal.document.created' AND aggregate_id = ?`
        )
        .get(refund.id) as { payload: string };
      expect(JSON.parse(event.payload).employee_id).toBe('emp-1');
      expect(JSON.parse(event.payload).employee_assertion).toBe(refund.employee_assertion);
    });

    it('the generic route no longer issues a Refund or a Copy from client-supplied amounts', async () => {
      const original = await sale();
      const refund = await issue(
        saleBody('order-1', {
          transactionType: 'Refund',
          referentDocumentNumber: original.invoice_number,
        })
      );
      const copy = await issue(
        saleBody('order-1', {
          invoiceType: 'Copy',
          referentDocumentNumber: original.invoice_number,
        })
      );
      expect(refund.statusCode).toBe(409);
      expect(refund.json().code).toBe('USE_REFUND_ROUTE');
      expect(copy.statusCode).toBe(409);
      expect(copy.json().code).toBe('USE_COPY_ROUTE');
      expect(count()).toBe(1);
    });
  });

  describe('order keys and Advance edge cases', () => {
    it('refuses a client orderId in the reserved advance: namespace unless it is an Advance (400)', async () => {
      const res = await issue(saleBody('advance:order-1'));
      expect(res.statusCode).toBe(400);
      expect(res.json().code).toBe('ORDER_ID_RESERVED');
      expect(count()).toBe(0);
    });

    it('keeps the REAL order id in outbox events and adds order_key for the stored key', async () => {
      const advance = (await issue(saleBody('order-77', { invoiceType: 'Advance' }))).json()
        .document;
      expect(advance.order_id).toBe('advance:order-77');
      const event = h.db
        .prepare(
          `SELECT payload FROM outbox WHERE aggregate_id = ? AND event_type = 'fiscal.document.created'`
        )
        .get(advance.id) as { payload: string };
      const payload = JSON.parse(event.payload);
      expect(payload.order_id).toBe('order-77');
      expect(payload.order_key).toBe('advance:order-77');

      h.failures.push(new FiscalProviderError('Bad', false, 'BAD_REQUEST', 400));
      const failed = (await issue(saleBody('order-78', { invoiceType: 'Advance' }))).json()
        .document;
      const failedEvent = h.db
        .prepare(
          `SELECT payload FROM outbox WHERE aggregate_id = ? AND event_type = 'fiscal.document.failed'`
        )
        .get(failed.id) as { payload: string };
      expect(JSON.parse(failedEvent.payload).order_id).toBe('order-78');
    });

    it('finds an Advance stored under the raw order id before the namespace existed', async () => {
      h.db
        .prepare(
          `INSERT INTO fiscal_documents (id, tenant_id, location_id, order_id, invoice_type, transaction_type,
             total_amount_minor, invoice_number, status, attempt_count)
           VALUES ('legacyadv', ?, ?, 'adv-old', 'Advance', 'Sale', 10000, 'OLD-1', 'succeeded', 1)`
        )
        .run(TENANT, LOCATION);
      const callsBefore = h.requests.length;

      const again = await issue(saleBody('adv-old', { invoiceType: 'Advance' }));

      expect(again.json().document.id).toBe('legacyadv');
      expect(h.requests.length).toBe(callsBefore);
      const docs = (
        await h.app.inject({
          method: 'GET',
          url: '/fiscal/invoices?orderId=adv-old',
          headers: h.headers,
        })
      ).json().documents as Array<{ id: string }>;
      expect(docs.map((d) => d.id)).toEqual(['legacyadv']);
    });
  });

  describe('succeed() never overwrites a settled row', () => {
    const result = {
      invoiceNumber: 'LATE-1',
      verificationUrl: null,
      qrCodeBase64: null,
      signature: 'x',
      taxItems: [],
      invoiceImageBase64: null,
      sdcDateTime: '2026-12-08T11:00:00.0000000+01:00',
      totalAmount: 0,
    };

    it('leaves a failed_terminal document failed', async () => {
      h.failures.push(new FiscalProviderError('Bad', false, 'BAD_REQUEST', 400));
      const doc = (await issue(saleBody('order-s1'))).json().document;

      (h.service as any).succeed(doc.id, result);

      expect(h.service.getById(doc.id)?.status).toBe('failed_terminal');
      expect(h.service.getById(doc.id)?.invoice_number).toBeNull();
    });

    it('leaves a succeeded document with its original invoice number', async () => {
      const doc = await sale('order-s2');

      (h.service as any).succeed(doc.id, result);

      expect(h.service.getById(doc.id)?.invoice_number).toBe(doc.invoice_number);
    });
  });

  describe('migration to v24 (recent-documents index)', () => {
    it('creates the (tenant, location, created_at) index on an existing v23 database', () => {
      const db = new Database(':memory:');
      runMigrations(db);
      db.exec('DROP INDEX idx_fiscal_documents_scope_created');
      db.exec('DELETE FROM schema_version');
      db.prepare('INSERT INTO schema_version (version) VALUES (23)').run();

      runMigrations(db);

      const index = db
        .prepare("SELECT sql FROM sqlite_master WHERE name = 'idx_fiscal_documents_scope_created'")
        .get() as { sql: string } | undefined;
      expect(index?.sql).toContain('tenant_id, location_id, created_at');
      expect(
        (db.prepare('SELECT MAX(version) AS v FROM schema_version').get() as { v: number }).v
      ).toBe(SCHEMA_VERSION);
      db.close();
    });
  });

  describe('migration to v23', () => {
    it('adds the employee columns and lets a failed Refund stop holding the unique slot', () => {
      const db = new Database(':memory:');
      runMigrations(db);
      db.exec('DROP INDEX idx_fiscal_documents_original_unique');
      db.exec(
        `CREATE UNIQUE INDEX idx_fiscal_documents_original_unique ON fiscal_documents(tenant_id, location_id, order_id, transaction_type) WHERE invoice_type != 'Copy'`
      );
      db.exec('ALTER TABLE fiscal_documents DROP COLUMN employee_id');
      db.exec('ALTER TABLE fiscal_documents DROP COLUMN employee_assertion');
      db.exec('DELETE FROM schema_version');
      db.prepare('INSERT INTO schema_version (version) VALUES (22)').run();

      runMigrations(db);

      const columns = (
        db.prepare('PRAGMA table_info(fiscal_documents)').all() as Array<{ name: string }>
      ).map((c) => c.name);
      expect(columns).toEqual(expect.arrayContaining(['employee_id', 'employee_assertion']));
      const index = db
        .prepare(
          "SELECT sql FROM sqlite_master WHERE name = 'idx_fiscal_documents_original_unique'"
        )
        .get() as { sql: string };
      expect(index.sql).toContain('failed_terminal');
      db.close();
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
        payments: [{ paymentType: 'Cash', amountMinor: 10000 }],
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
        // This test is about the terminal event, so it uses the burst-only policy; the long outage
        // tail (the default) is covered in fiscal-pfr-long-outage.test.ts.
        outageRetries: 0,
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

  describe('tender (payment types) on the document', () => {
    const MIXED = [
      { amountMinor: 4000, paymentType: 'Cash' },
      { amountMinor: 6000, paymentType: 'Card' },
    ];
    const asWire = (p: typeof MIXED) =>
      p.map((x) => ({ paymentType: x.paymentType, amountMinor: x.amountMinor }));
    const list = async (url: string) =>
      (await h.app.inject({ method: 'GET', url, headers: h.headers })).json().documents as Array<{
        id: string;
        payments: unknown;
      }>;
    const outbox = (type: string) =>
      h.db.prepare('SELECT payload FROM outbox WHERE event_type = ?').all(type) as Array<{
        payload: string;
      }>;

    it('lists the tender of a cash sale in both the order list and the recent list', async () => {
      const doc = await sale('order-t1');
      const expected = [{ paymentType: 'Cash', amountMinor: 10000 }];
      const byOrder = await list('/fiscal/invoices?orderId=order-t1');
      expect(byOrder.find((d) => d.id === doc.id)?.payments).toEqual(expected);
      const recent = await list('/fiscal/invoices');
      expect(recent.find((d) => d.id === doc.id)?.payments).toEqual(expected);
    });

    it('keeps a split tender as sent, and the storno and the copy inherit the original tender', async () => {
      const original = (await issue(saleBody('order-t2', { payments: MIXED }))).json().document;
      const refund = (await post(`/fiscal/invoices/${original.id}/refund`)).json().document;
      const copy = (await post(`/fiscal/invoices/${original.id}/copy`)).json().document;
      const docs = await list('/fiscal/invoices?orderId=order-t2');
      for (const id of [original.id, refund.id, copy.id]) {
        expect(docs.find((d) => d.id === id)?.payments).toEqual(asWire(MIXED));
      }
    });

    it('a row from before v25 reads as unknown tender (null), never guessed as cash', async () => {
      const doc = await sale('order-t3');
      h.db.prepare('UPDATE fiscal_documents SET payments = NULL WHERE id = ?').run(doc.id);
      expect((await list('/fiscal/invoices')).find((d) => d.id === doc.id)?.payments).toBeNull();
    });

    it('fiscal.document.created and .failed carry the tender as a list', async () => {
      const created = (await issue(saleBody('order-t4', { payments: MIXED }))).json().document;
      const createdEvent = JSON.parse(outbox('fiscal.document.created')[0].payload);
      expect(createdEvent.id).toBe(created.id);
      expect(createdEvent.payments).toEqual(asWire(MIXED));

      h.failures.push(new FiscalProviderError('Bad tax label', false, 'BAD_REQUEST', 400));
      await issue(saleBody('order-t5', { payments: MIXED }));
      const failedEvent = JSON.parse(outbox('fiscal.document.failed')[0].payload);
      expect(failedEvent.payments).toEqual(asWire(MIXED));
    });
  });

  describe('migration to v25 (tender column)', () => {
    it('adds payments to an existing v24 database, existing rows stay unknown (NULL)', () => {
      const db = new Database(':memory:');
      runMigrations(db);
      db.exec('ALTER TABLE fiscal_documents DROP COLUMN payments');
      db.exec('DELETE FROM schema_version');
      db.prepare('INSERT INTO schema_version (version) VALUES (24)').run();
      db.prepare(
        `INSERT INTO fiscal_documents (id, tenant_id, location_id, order_id, invoice_type, transaction_type, total_amount_minor, status, request_payload)
         VALUES ('old-1', 't', 'l', 'o', 'Normal', 'Sale', 100, 'succeeded', '{"payments":[{"amountMinor":100,"paymentType":"Card"}]}')`
      ).run();

      runMigrations(db);

      const columns = (
        db.prepare('PRAGMA table_info(fiscal_documents)').all() as Array<{ name: string }>
      ).map((c) => c.name);
      expect(columns).toContain('payments');
      expect(db.prepare("SELECT payments FROM fiscal_documents WHERE id = 'old-1'").get()).toEqual({
        payments: null,
      });
      expect(
        (db.prepare('SELECT MAX(version) AS v FROM schema_version').get() as { v: number }).v
      ).toBe(SCHEMA_VERSION);
      // The v29 KDS tables must also arrive on a database that only had v24.
      const tables = (
        db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as Array<{
          name: string;
        }>
      ).map((t) => t.name);
      expect(tables).toEqual(expect.arrayContaining(['local_kds_items', 'kds_bump_log']));
      expect(db.prepare("SELECT id FROM fiscal_documents WHERE id = 'old-1'").get()).toEqual({
        id: 'old-1',
      });
      expect(() => runMigrations(db)).not.toThrow();
      db.close();
    });
  });

  describe('storno supervisor approval', () => {
    const profile = (threshold: number) =>
      h.db
        .prepare(
          'UPDATE fiscal_profiles SET storno_approval_threshold_minor = ? WHERE tenant_id = ? AND location_id = ?'
        )
        .run(threshold, TENANT, LOCATION);
    const approval = (docId: string, over: Parameters<typeof makeApproval>[1] = {}) =>
      makeApproval(h.keys, {
        tenant_id: TENANT,
        approver_id: 'sup-1',
        requester_id: 'emp-1',
        document_id: docId,
        ...over,
      });
    const refund = (docId: string, token?: string, headers = h.emp) =>
      h.app.inject({
        method: 'POST',
        url: `/fiscal/invoices/${docId}/refund`,
        headers: token ? { ...headers, 'x-approval-assertion': token } : headers,
      });
    const refunds = () => count("transaction_type = 'Refund'");
    async function sale10000(orderId = 'order-1') {
      const original = await sale(orderId);
      profile(0); // production default: every storno needs approval
      return original;
    }

    it('refuses a storno with no approval (403 APPROVAL_REQUIRED) and issues nothing', async () => {
      const original = await sale10000();
      const before = h.requests.length;
      const res = await refund(original.id);
      expect(res.statusCode).toBe(403);
      expect(res.json().code).toBe('APPROVAL_REQUIRED');
      expect(res.json().error).toMatch(/supervizor/i);
      expect(refunds()).toBe(0);
      expect(h.requests.length).toBe(before);
    });

    it('issues the storno with a valid approval and records the approver on the document and the event', async () => {
      const original = await sale10000();
      const token = approval(original.id);
      const res = await refund(original.id, token);
      expect(res.statusCode).toBe(201);
      const row = h.db
        .prepare(
          "SELECT employee_id, approved_by_employee_id, approval_assertion FROM fiscal_documents WHERE transaction_type = 'Refund'"
        )
        .get() as any;
      expect(row).toEqual({
        employee_id: 'emp-1',
        approved_by_employee_id: 'sup-1',
        approval_assertion: token,
      });
      const event = JSON.parse(
        (
          h.db
            .prepare(
              "SELECT payload FROM outbox WHERE event_type = 'fiscal.document.created' AND aggregate_id = ?"
            )
            .get(res.json().document.id) as { payload: string }
        ).payload
      );
      expect(event).toMatchObject({ approved_by_employee_id: 'sup-1', approval_assertion: token });
    });

    it('lets the supervisor approve their own storno', async () => {
      const original = await sale10000();
      const res = await refund(original.id, approval(original.id, { approver_id: 'emp-1' }));
      expect(res.statusCode).toBe(201);
    });

    it.each([
      ['another document', (_id: string) => approval('some-other-doc')],
      ['another cashier', (id: string) => approval(id, { requester_id: 'emp-2' })],
      ['another tenant', (id: string) => approval(id, { tenant_id: 'tenant-other' })],
      [
        'an expired token',
        (id: string) => approval(id, { expires_at: new Date(Date.now() - 1000).toISOString() }),
      ],
      [
        'a wrong signature domain',
        (id: string) => approval(id, { prefix: 'pos.employee_assertion.v1\n' }),
      ],
      ['garbage', () => 'not-a-token'],
    ])('refuses a token for %s with 403 APPROVAL_INVALID and issues nothing', async (_n, make) => {
      const original = await sale10000();
      const res = await refund(original.id, make(original.id));
      expect(res.statusCode).toBe(403);
      expect(res.json().code).toBe('APPROVAL_INVALID');
      expect(refunds()).toBe(0);
    });

    it('is single use: replaying a token is refused before the storno is even looked at', async () => {
      const original = await sale10000();
      const token = approval(original.id);
      expect((await refund(original.id, token)).statusCode).toBe(201);
      const again = await refund(original.id, token);
      expect(again.statusCode).toBe(403);
      expect(again.json().code).toBe('APPROVAL_INVALID');
    });

    it('needs approval only ABOVE the threshold: equal passes without one, one minor unit less does not', async () => {
      const original = await sale(); // total 10000
      profile(10000);
      expect((await refund(original.id)).statusCode).toBe(201);
      expect(
        h.db
          .prepare(
            "SELECT approved_by_employee_id AS a FROM fiscal_documents WHERE transaction_type = 'Refund'"
          )
          .get()
      ).toEqual({ a: null });

      const second = await sale('order-2');
      profile(9999);
      const res = await refund(second.id);
      expect(res.statusCode).toBe(403);
      expect(res.json().code).toBe('APPROVAL_REQUIRED');
    });

    it('does not say a document exists: an unknown or foreign id is 404 with or without approval', async () => {
      const original = await sale10000();
      expect((await refund('nope')).statusCode).toBe(404);
      expect((await refund(original.id, undefined, h.other)).statusCode).toBe(404);
      expect((await refund(original.id, undefined, h.otherLocation)).statusCode).toBe(404);
    });

    it('still demands the employee assertion first (a till with no cashier gets EMPLOYEE_REQUIRED)', async () => {
      const original = await sale10000();
      const res = await refund(original.id, approval(original.id), h.headers);
      expect(res.statusCode).toBe(403);
      expect(res.json().code).toBe('EMPLOYEE_REQUIRED');
    });

    it('applies to a cashier holding the refund key only: copy needs no approval', async () => {
      const original = await sale10000();
      expect((await post(`/fiscal/invoices/${original.id}/copy`)).statusCode).toBe(201);
    });

    it('keeps the threshold per location and does not leak it across tenants in GET /fiscal/profiles', async () => {
      await sale10000();
      const res = await h.app.inject({
        method: 'GET',
        url: '/fiscal/profiles',
        headers: h.headers,
      });
      expect(res.json().stornoApprovalThresholdMinor).toBe(0);
      expect(res.json().profiles).toHaveLength(1);
      expect(res.json().profiles[0].storno_approval_threshold_minor).toBe(0);
    });

    it('a location with no profile gets FISCAL_PROFILE_NOT_CONFIGURED, not a request for approval it could never use', async () => {
      const original = await sale10000();
      h.db.prepare('DELETE FROM fiscal_profiles').run();
      const res = await refund(original.id);
      expect(res.statusCode).toBe(409);
      expect(res.json().code).toBe('FISCAL_PROFILE_NOT_CONFIGURED');
    });

    it('with no profile the threshold is 0 too (the effective value is fail-closed)', async () => {
      const res = await h.app.inject({
        method: 'GET',
        url: '/fiscal/profiles',
        headers: addDeviceNoProfile(h),
      });
      expect(res.json().stornoApprovalThresholdMinor).toBe(0);
    });

    describe('POST /fiscal/profiles stornoApprovalThresholdMinor', () => {
      // Writing a profile needs a manager's assertion; the till's own cashier (refund/copy keys
      // only) is refused, which inbound-auth.test.ts pins.
      const managerHeaders = () => ({
        ...h.headers,
        'x-employee-assertion': makeAssertion(h.keys, {
          tenant_id: TENANT,
          employee_id: 'mgr-1',
          permissions: ['settings.manage'],
        }),
      });
      const upsert = (payload: Record<string, unknown>) =>
        h.app.inject({
          method: 'POST',
          url: '/fiscal/profiles',
          headers: managerHeaders(),
          payload,
        });
      const stored = () =>
        (
          h.db
            .prepare(
              'SELECT storno_approval_threshold_minor AS t FROM fiscal_profiles WHERE id = ?'
            )
            .get('profile-dev-main') as { t: number }
        ).t;

      it('stores a non-negative integer', async () => {
        expect(
          (await upsert({ id: 'profile-dev-main', stornoApprovalThresholdMinor: 500000 }))
            .statusCode
        ).toBe(201);
        expect(stored()).toBe(500000);
      });

      it('keeps the stored value when the field is omitted (an unrelated profile edit must not reset it)', async () => {
        await upsert({ id: 'profile-dev-main', stornoApprovalThresholdMinor: 500000 });
        await upsert({ id: 'profile-dev-main', businessName: 'Kafana' });
        expect(stored()).toBe(500000);
      });

      it.each([-1, 1.5, 2 ** 31, 'abc'])('rejects %p', async (value) => {
        const res = await upsert({ id: 'profile-dev-main', stornoApprovalThresholdMinor: value });
        expect(res.statusCode).toBe(400);
      });
    });
  });
});
