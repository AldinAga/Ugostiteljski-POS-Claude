import * as fs from 'node:fs';
import * as path from 'node:path';
import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import { SyncService } from '../sync/sync.service';
import { SyncEventDto } from '../sync/sync.dto';
import { FiscalMirrorService } from './fiscal-mirror.service';
import { GATEWAY_ENFORCED_PERMISSIONS } from '../auth/employee-assertion.service';
import * as schema from '../../database/schema';

/**
 * Cross-lane contract: the fixtures below are the outbox payloads of
 * apps/site-gateway/src/components/fiscal/fiscalization.service.ts (enqueueOutboxEvent and
 * enqueueFailedEvent), field for field and with the same JSON types (tax_items and
 * request_payload are JSON TEXT columns there). Driven through the REAL SyncEventDto
 * validation, the REAL SyncService.ingestEvent and the REAL FiscalMirrorService; only the
 * database is a recording fake. If either side renames a field, this fails.
 */
const TENANT = '11111111-1111-4111-8111-111111111111';
const DEVICE = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';
const LOCATION = '22222222-2222-4222-8222-222222222222';
const ORDER = '33333333-3333-4333-8333-333333333333';
const DOC_ID = 'a1b2c3d4e5f60718293a4b5c6d7e8f90'; // 32 hex: a PFR RequestId, not a uuid
const BEARER = 'HEADER.SIGNATURE-bearer';

/** enqueueOutboxEvent: the whole fiscal_documents row, order_id real, order_key the stored key. */
const gatewayCreated = (over: Record<string, unknown> = {}) => ({
  id: DOC_ID,
  tenant_id: TENANT,
  location_id: LOCATION,
  order_id: ORDER,
  order_key: `advance:${ORDER}`,
  invoice_type: 'Advance',
  transaction_type: 'Sale',
  total_amount_minor: 125000,
  invoice_number: 'ABCD1234-EFGH5678-42',
  verification_url: 'https://sandbox.suf.purs.gov.rs/v/?vl=abc',
  qr_code_base64: 'QR-IMAGE',
  signature: 'SIG',
  tax_items: '[{"label":"A","amount":1000}]',
  invoice_image_base64: 'RECEIPT-IMAGE',
  sdc_date_time: '2026-12-08T10:00:00.000+01:00',
  referent_document_number: null,
  status: 'succeeded',
  attempt_count: 1,
  last_error: null,
  next_attempt_at: null,
  request_payload: '{"cashier":"Marko","payments":[{"amountMinor":125000,"paymentType":"Cash"}]}',
  // enqueueOutboxEvent parses the stored tender into a list (null when unknown).
  payments: [{ paymentType: 'Cash', amountMinor: 125000 }],
  created_at: '2026-12-08 09:59:59',
  completed_at: '2026-12-08 10:00:00',
  employee_assertion: BEARER,
  ...over,
});

/** enqueueFailedEvent: ten fields, no status, no image, no request payload. */
const gatewayFailed = (over: Record<string, unknown> = {}) => ({
  id: DOC_ID,
  tenant_id: TENANT,
  location_id: LOCATION,
  order_id: ORDER,
  invoice_type: 'Normal',
  transaction_type: 'Refund',
  total_amount_minor: 5000,
  referent_document_number: 'ABCD1234-EFGH5678-41',
  last_error: 'PFR refused: referent document unknown',
  payments: [
    { paymentType: 'Cash', amountMinor: 2000 },
    { paymentType: 'Card', amountMinor: 3000 },
  ],
  employee_assertion: BEARER,
  ...over,
});

const envelope = (eventType: string, payload: Record<string, unknown>) => ({
  eventId: 'f0f0f0f0-1111-4222-8333-444455556666',
  tenantId: TENANT,
  gatewayId: 'gw-1',
  aggregateType: 'fiscal_document',
  aggregateId: DOC_ID,
  eventType,
  occurredAt: '2026-12-08T10:00:01.000Z',
  payload,
});

function harness() {
  const mirrored: any[] = [];
  const inbox: any[] = [];
  const db: any = {
    transaction: async (fn: (tx: unknown) => unknown) => fn(db),
    select: () => ({
      from: () => ({ where: () => ({ limit: async () => [{ id: LOCATION }] }) }),
    }),
    insert: (table: unknown) => ({
      values: (v: any) => {
        (table === schema.fiscalDocuments ? mirrored : inbox).push(v);
        return { onConflictDoNothing: () => ({ returning: async () => [{ id: 'row' }] }) };
      },
    }),
  };
  const service = new SyncService(db, {} as any, {} as any, {} as any, new FiscalMirrorService(db));
  return { service, mirrored, inbox };
}

async function ingest(eventType: string, payload: Record<string, unknown>) {
  const dto = plainToInstance(SyncEventDto, envelope(eventType, payload));
  const errors = await validate(dto);
  expect(errors).toEqual([]);
  const h = harness();
  const result = await h.service.ingestEvent(TENANT, DEVICE, dto, LOCATION);
  return { ...h, result };
}

describe('gateway -> cloud fiscal event contract', () => {
  it('fiscal.document.created: accepted, mirrored with the real order id and the gateway key', async () => {
    const { result, mirrored, inbox } = await ingest('fiscal.document.created', gatewayCreated());
    expect(result.status).toBe('accepted');
    expect(mirrored).toHaveLength(1);
    expect(mirrored[0]).toMatchObject({
      tenantId: TENANT,
      locationId: LOCATION,
      gatewayDocumentId: DOC_ID,
      orderId: ORDER,
      orderKey: `advance:${ORDER}`,
      invoiceType: 'Advance',
      transactionType: 'Sale',
      totalAmountMinor: 125000,
      status: 'succeeded',
      invoiceNumber: 'ABCD1234-EFGH5678-42',
      cashier: 'Marko',
    });
    expect(mirrored[0].taxItems).toEqual([{ label: 'A', amount: 1000 }]);
    expect(mirrored[0].payments).toEqual([{ paymentType: 'Cash', amountMinor: 125000 }]);
    expect(JSON.stringify([mirrored, inbox])).not.toContain(BEARER);
    expect(inbox[0].payload).not.toHaveProperty('employee_assertion');
  });

  it('fiscal.document.failed: accepted with no status field, mirrored as failed_terminal', async () => {
    const payload = gatewayFailed();
    expect(payload).not.toHaveProperty('status');
    const { result, mirrored, inbox } = await ingest('fiscal.document.failed', payload);
    expect(result.status).toBe('accepted');
    expect(mirrored[0]).toMatchObject({
      gatewayDocumentId: DOC_ID,
      orderId: ORDER,
      status: 'failed_terminal',
      transactionType: 'Refund',
      referentDocumentNumber: 'ABCD1234-EFGH5678-41',
      lastError: 'PFR refused: referent document unknown',
    });
    expect(mirrored[0].payments).toEqual([
      { paymentType: 'Cash', amountMinor: 2000 },
      { paymentType: 'Card', amountMinor: 3000 },
    ]);
    expect(JSON.stringify([mirrored, inbox])).not.toContain(BEARER);
  });

  it('an unknown tender is stored as null, and a malformed one is never stored as given', async () => {
    const { payments: _p, request_payload: _r, ...legacy } = gatewayCreated();
    const absent = await ingest('fiscal.document.created', legacy);
    expect(absent.mirrored[0].payments).toBeNull();

    // An older gateway sends no payments field but its request payload still carries the tender.
    const { payments: _explicit, ...older } = gatewayCreated();
    const fromRequest = await ingest('fiscal.document.created', older);
    expect(fromRequest.mirrored[0].payments).toEqual([
      { paymentType: 'Cash', amountMinor: 125000 },
    ]);

    for (const bad of [
      [{ paymentType: 'Cash', amount: 125000 }], // renamed amount field
      [{ paymentType: 'Bitcoin', amountMinor: 125000 }],
      [{ paymentType: 'Cash', amountMinor: 12.5 }],
      [],
      'Cash',
    ]) {
      const got = await ingest('fiscal.document.created', gatewayCreated({ payments: bad }));
      expect(got.result.status).toBe('accepted');
      expect(got.mirrored[0].payments).toBeNull();
    }
  });

  it('a renamed gateway field is not silently accepted (mutation control)', async () => {
    const { employee_assertion: _a, ...ok } = gatewayCreated();
    const renamed = { ...ok, total_minor: ok.total_amount_minor } as Record<string, unknown>;
    delete renamed.total_amount_minor;
    const h = harness();
    const dto = plainToInstance(SyncEventDto, envelope('fiscal.document.created', renamed));
    const result = await h.service.ingestEvent(TENANT, DEVICE, dto, LOCATION);
    expect(result.status).toBe('rejected');
    expect(h.mirrored).toHaveLength(0);
  });

  it('the permission keys the gateway checks are the ones the cloud puts in an assertion', () => {
    const src = fs.readFileSync(
      path.resolve(__dirname, '../../../../site-gateway/src/components/fiscal/fiscal-routes.ts'),
      'utf8'
    );
    const checked = [...src.matchAll(/'(pos\.(?:payments\.refund|fiscal\.copy))'/g)].map(
      (m) => m[1]
    );
    expect(new Set(checked)).toEqual(new Set(['pos.payments.refund', 'pos.fiscal.copy']));
    for (const key of checked) {
      expect(GATEWAY_ENFORCED_PERMISSIONS as readonly string[]).toContain(key);
    }
  });
});
