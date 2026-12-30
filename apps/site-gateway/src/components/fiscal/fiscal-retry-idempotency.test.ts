import Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { runMigrations } from '../../database/migrate.js';
import { FiscalizationService } from './fiscalization.service.js';
import { HttpFiscalizationProvider, type FetchLike } from './http-provider.js';

/**
 * CHARACTERISATION: what the gateway sends to the PFR when it sends the same receipt again.
 *
 * A receipt is re-sent after a timeout, a dropped connection, a 5xx, or a restart of the gateway,
 * and in every one of those the PFR may already have issued it. The only thing standing between
 * that and a second fiscal receipt is that the PFR recognises the repeat. The gateway has no
 * lookup of its own: it never asks the PFR "did you already issue request X?". So the whole
 * protection is these two facts, pinned here:
 *
 *   1. every attempt for one document carries the same `RequestId` header (the document's id), and
 *   2. every attempt carries the same body, byte for byte.
 *
 * Whether the PFR really answers a repeated RequestId with the original receipt is a property of
 * the device and is NOT shown here (see docs/pfr-dobavljac-pitanja-deduplikacija.md).
 *
 * Real: FiscalizationService, its tick(), the SQLite schema, and the real HttpFiscalizationProvider
 * (so the real header and body construction). Stubbed: `fetch`, which records every call and fails
 * or answers as the test says. The retry policy is not under test and is not changed.
 */

const ENV_NAME = 'TEST_PFR_API_KEY_RETRY';

type Step = 'network-error' | 'abort' | 'http-500' | 'http-400' | 'ok';

function seedPaidOrder(db: Database.Database, id: string): void {
  db.prepare(
    `INSERT INTO local_orders (id, tenant_id, location_id, business_date, local_sequence, created_at)
     VALUES (?, 't', 'l', '2026-12-23', 1, '2026-12-23 09:00:00')`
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

const sale = (orderId: string) => ({
  tenantId: 't',
  locationId: 'l',
  orderId,
  totalAmountMinor: 100,
  items: [{ name: 'Kafa', taxLabel: 'Đ', totalAmountMinor: 100, unitPriceMinor: 100, quantity: 1 }],
  payments: [{ amountMinor: 100, paymentType: 'Cash' as const }],
});

function build(script: Step[]) {
  const db = new Database(':memory:');
  runMigrations(db);
  const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } as any;

  /** Every call fetch received, in order. */
  const calls: { url: string; method: string; requestId: string; body: string }[] = [];
  let n = 0;
  const fetchFn = vi.fn(async (url: string, init: RequestInit) => {
    const headers = init.headers as Record<string, string>;
    calls.push({
      url,
      method: String(init.method),
      requestId: headers.RequestId,
      body: String(init.body),
    });
    const step = script[Math.min(n++, script.length - 1)];
    if (step === 'network-error') throw new TypeError('fetch failed');
    if (step === 'abort')
      throw Object.assign(new Error('This operation was aborted'), { name: 'AbortError' });
    if (step === 'http-500') return new Response('{"messages":"device busy"}', { status: 500 });
    if (step === 'http-400') return new Response('{"messages":"rejected"}', { status: 400 });
    return new Response(JSON.stringify({ invoiceNumber: `REAL-${n}` }), { status: 200 });
  });

  const makeService = () => {
    const service = new FiscalizationService(db, logger, {
      baseBackoffMs: 0,
      provider: new HttpFiscalizationProvider({ fetchFn: fetchFn as unknown as FetchLike }),
    });
    service.upsertProfile({
      id: 'p-1',
      tenant_id: 't',
      location_id: 'l',
      provider: 'mock',
      base_url: 'http://pfr.invalid:8080',
      api_key_ref: ENV_NAME,
      pfr_type: 'LPFR',
      business_name: null,
      tin: null,
      active: 1,
      fiscal_compliance_mode: 'optional',
    });
    return service;
  };
  const tickDue = async (service: FiscalizationService) => {
    db.prepare(
      `UPDATE fiscal_documents SET next_attempt_at = NULL WHERE status = 'failed_retryable'`
    ).run();
    await service.tick();
  };
  return { db, calls, makeService, tickDue };
}

describe('re-sending a receipt to the PFR carries the same RequestId and the same body', () => {
  beforeEach(() => {
    process.env[ENV_NAME] = 'test-key';
  });
  afterEach(() => {
    delete process.env[ENV_NAME];
  });

  it.each<[string, Step]>([
    ['the connection is refused or dropped', 'network-error'],
    ['the request times out (the PFR may have answered into the void)', 'abort'],
    ['the PFR answers 5xx', 'http-500'],
  ])('after a failure where %s, the retry is the same request', async (_name, failure) => {
    const g = build([failure, failure, 'ok']);
    const service = g.makeService();
    seedPaidOrder(g.db, 'o-1');
    const doc = await service.issue(sale('o-1'));
    await g.tickDue(service);
    await g.tickDue(service);

    expect(g.calls).toHaveLength(3);
    // The RequestId is the document's own id, on every attempt.
    expect(new Set(g.calls.map((c) => c.requestId))).toEqual(new Set([doc.id]));
    // Same endpoint, same method, identical body.
    expect(new Set(g.calls.map((c) => c.url)).size).toBe(1);
    expect(new Set(g.calls.map((c) => c.method))).toEqual(new Set(['POST']));
    expect(new Set(g.calls.map((c) => c.body)).size).toBe(1);
    expect(service.getById(doc.id)!.status).toBe('succeeded');
  });

  it('after a restart of the gateway, the rebuilt request is the same one', async () => {
    const g = build(['abort', 'ok']);
    const first = g.makeService();
    seedPaidOrder(g.db, 'o-1');
    const doc = await first.issue(sale('o-1'));

    // A new process on the same database: the request is rebuilt from the persisted payload.
    const second = g.makeService();
    await g.tickDue(second);

    expect(g.calls).toHaveLength(2);
    expect(g.calls[1]!.requestId).toBe(g.calls[0]!.requestId);
    expect(g.calls[0]!.requestId).toBe(doc.id);
    expect(g.calls[1]!.body).toBe(g.calls[0]!.body);
  });

  it('a till that asks again for the same order gets the same document, not a second RequestId', async () => {
    const g = build(['abort', 'ok']);
    const service = g.makeService();
    seedPaidOrder(g.db, 'o-1');
    const a = await service.issue(sale('o-1'));
    // The till never saw the answer and sends the receipt again.
    const b = await service.issue(sale('o-1'));

    expect(b.id).toBe(a.id);
    expect(
      (g.db.prepare('SELECT COUNT(*) AS c FROM fiscal_documents').get() as { c: number }).c
    ).toBe(1);
    expect(new Set(g.calls.map((c) => c.requestId))).toEqual(new Set([a.id]));
  });

  it('two different receipts never share a RequestId', async () => {
    const g = build(['ok']);
    const service = g.makeService();
    seedPaidOrder(g.db, 'o-1');
    seedPaidOrder(g.db, 'o-2');
    await service.issue(sale('o-1'));
    await service.issue(sale('o-2'));
    expect(g.calls).toHaveLength(2);
    expect(g.calls[0]!.requestId).not.toBe(g.calls[1]!.requestId);
  });

  // The same fake device the planned live trial would use (it answers 400, then success), but in
  // process: a receipt the PFR rejects is given up at once, and the supervisor's resend puts the
  // SAME document back, which then goes out as the same request.
  const SCOPE = { tenantId: 't', locationId: 'l' };
  const SUPERVISED = {
    employeeId: 'emp-1',
    assertion: 'a',
    approval: { approverId: 'sup-1', assertion: 'ap' },
  };

  it.each<[string, Step[]]>([
    ['the PFR rejects it (4xx), at once', ['http-400', 'ok']],
    [
      'the PFR was unreachable for all 5 attempts',
      ['http-500', 'http-500', 'http-500', 'http-500', 'http-500', 'ok'],
    ],
  ])(
    'after the receipt is given up because %s, a resend sends the same RequestId and body',
    async (_name, script) => {
      const g = build(script);
      const service = g.makeService();
      seedPaidOrder(g.db, 'o-1');
      const doc = await service.issue(sale('o-1'));
      for (let i = 0; i < 5; i += 1) await g.tickDue(service);
      expect(service.getById(doc.id)!.status).toBe('failed_terminal');
      const attempts = g.calls.length;

      const res = service.resend(SCOPE, doc.id, SUPERVISED);
      expect(res.kind).toBe('document');
      // The resend itself sends nothing; the worker does.
      expect(g.calls).toHaveLength(attempts);
      await g.tickDue(service);

      expect(g.calls).toHaveLength(attempts + 1);
      expect(new Set(g.calls.map((c) => c.requestId))).toEqual(new Set([doc.id]));
      expect(new Set(g.calls.map((c) => c.body)).size).toBe(1);
      expect(service.getById(doc.id)!.status).toBe('succeeded');
      expect(
        (g.db.prepare('SELECT COUNT(*) AS c FROM fiscal_documents').get() as { c: number }).c
      ).toBe(1);
    }
  );

  it('the gateway never asks the PFR whether a request was already issued: it only POSTs the invoice again', async () => {
    // Characterisation of a GAP, not a wish: there is no status lookup before a re-send, so the
    // PFR's own handling of a repeated RequestId is the only protection against a duplicate.
    const g = build(['abort', 'abort', 'ok']);
    const service = g.makeService();
    seedPaidOrder(g.db, 'o-1');
    await service.issue(sale('o-1'));
    await g.tickDue(service);
    await g.tickDue(service);
    expect(g.calls.every((c) => c.method === 'POST' && c.url.endsWith('/api/invoices'))).toBe(true);
  });
});
