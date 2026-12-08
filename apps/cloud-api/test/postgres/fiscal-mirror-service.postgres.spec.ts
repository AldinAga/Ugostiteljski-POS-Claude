import { randomUUID } from 'crypto';
import { and, eq } from 'drizzle-orm';
import { sql } from 'drizzle-orm';
import * as schema from '../../src/database/schema';
import { FiscalMirrorService } from '../../src/modules/fiscal/fiscal-mirror.service';
import { closePostgresTestDb, getPostgresTestDb } from './db';

/**
 * FiscalMirrorService against real SQL. The predicates that matter here (tenant scoping of the
 * replay lookup and of the failed -> succeeded claim, the ON CONFLICT clause) are only
 * evaluated by a database; a hand-rolled fake would let a deleted predicate pass.
 */
describe('FiscalMirrorService (real SQL)', () => {
  let db: Awaited<ReturnType<typeof getPostgresTestDb>>;
  let service: FiscalMirrorService;

  async function makeTenant(): Promise<{ tenantId: string; locationId: string }> {
    const tenantId = randomUUID();
    await db.execute(
      sql`insert into tenants (id, name, slug) values (${tenantId}, 'fms', ${'fms-' + tenantId})`
    );
    const le: any = await db.execute(
      sql`insert into legal_entities (tenant_id, name, address, is_default)
          values (${tenantId}, 'Firma', '{}'::jsonb, true) returning id`
    );
    const locationId = randomUUID();
    await db.execute(
      sql`insert into locations (id, tenant_id, legal_entity_id, name, code)
          values (${locationId}, ${tenantId}, ${le.rows[0].id}, 'Lokal', ${'L-' + locationId.slice(0, 8)})`
    );
    return { tenantId, locationId };
  }

  /** The gateway's fiscal_documents row as JSON.stringify'd into the outbox payload. */
  function created(tenantId: string, locationId: string, o: Record<string, unknown> = {}) {
    return {
      id: 'a'.repeat(32),
      tenant_id: tenantId,
      location_id: locationId,
      order_id: null,
      invoice_type: 'Normal',
      transaction_type: 'Sale',
      total_amount_minor: 120000,
      invoice_number: 'XYZ-1',
      verification_url: 'https://v.example/1',
      qr_code_base64: 'QR',
      signature: 'SIG',
      tax_items: JSON.stringify([{ label: 'A', categoryName: 'PDV', rate: 20, amount: 20000 }]),
      invoice_image_base64: 'IMG',
      sdc_date_time: '2026-12-08T10:00:00.000+01:00',
      referent_document_number: null,
      status: 'succeeded',
      attempt_count: 1,
      last_error: null,
      request_payload: JSON.stringify({
        cashier: 'Jelena',
        payments: [{ amount: 120000, paymentType: 'Cash' }],
        items: [{ name: 'Secret item' }],
      }),
      created_at: '2026-12-08T09:59:59.000Z',
      completed_at: '2026-12-08T10:00:01.000Z',
      ...o,
    };
  }

  function failed(tenantId: string, locationId: string, o: Record<string, unknown> = {}) {
    return {
      id: 'a'.repeat(32),
      tenant_id: tenantId,
      location_id: locationId,
      order_id: null,
      invoice_type: 'Normal',
      transaction_type: 'Sale',
      total_amount_minor: 120000,
      // the gateway's real failed payload has no status field
      referent_document_number: null,
      last_error: 'PFR: invalid tax label',
      created_at: '2026-12-08T09:59:59.000Z',
      ...o,
    };
  }

  const rows = (tenantId: string, gid = 'a'.repeat(32)) =>
    db
      .select()
      .from(schema.fiscalDocuments)
      .where(
        and(
          eq(schema.fiscalDocuments.tenantId, tenantId),
          eq(schema.fiscalDocuments.gatewayDocumentId, gid)
        )
      );

  beforeAll(async () => {
    db = await getPostgresTestDb();
    service = new FiscalMirrorService(db as any);
  });

  afterAll(async () => {
    await closePostgresTestDb();
  });

  it('mirrors a created document and keeps no printable image, signature or items', async () => {
    const { tenantId, locationId } = await makeTenant();
    const orderId = randomUUID();
    const res = await service.apply(
      tenantId,
      'fiscal.document.created',
      created(tenantId, locationId, { order_id: orderId }),
      locationId
    );
    expect(res).toEqual({ result: 'stored' });
    const [row] = await rows(tenantId);
    expect(row).toMatchObject({
      tenantId,
      locationId,
      orderId,
      invoiceType: 'Normal',
      transactionType: 'Sale',
      status: 'succeeded',
      totalAmountMinor: 120000,
      invoiceNumber: 'XYZ-1',
      cashier: 'Jelena',
      payments: [{ amount: 120000, paymentType: 'Cash' }],
      taxItems: [{ label: 'A', categoryName: 'PDV', rate: 20, amount: 20000 }],
    });
    expect(row.issuedAt.toISOString()).toBe('2026-12-08T10:00:01.000Z');
    expect(row.sdcDateTime?.toISOString()).toBe('2026-12-08T09:00:00.000Z');
    expect(JSON.stringify(row)).not.toMatch(/IMG|SIG|Secret item/);
  });

  it('a replay is a no-op: one row, reported unchanged', async () => {
    const { tenantId, locationId } = await makeTenant();
    const ev = created(tenantId, locationId);
    await service.apply(tenantId, 'fiscal.document.created', ev, locationId);
    const again = await service.apply(tenantId, 'fiscal.document.created', ev, locationId);
    expect(again).toEqual({ result: 'unchanged' });
    expect(await rows(tenantId)).toHaveLength(1);
  });

  it('refuses to change the invoice number of a mirrored document', async () => {
    const { tenantId, locationId } = await makeTenant();
    await service.apply(
      tenantId,
      'fiscal.document.created',
      created(tenantId, locationId),
      locationId
    );
    const res = await service.apply(
      tenantId,
      'fiscal.document.created',
      created(tenantId, locationId, { invoice_number: 'OTHER-9' }),
      locationId
    );
    expect(res).toMatchObject({ result: 'rejected' });
    expect((await rows(tenantId))[0].invoiceNumber).toBe('XYZ-1');
  });

  it('two tenants with the same gateway id are independent (replay lookup is tenant-scoped)', async () => {
    const a = await makeTenant();
    const b = await makeTenant();
    await service.apply(
      a.tenantId,
      'fiscal.document.created',
      created(a.tenantId, a.locationId, { invoice_number: 'A-1' }),
      a.locationId
    );
    await service.apply(
      b.tenantId,
      'fiscal.document.created',
      created(b.tenantId, b.locationId, { invoice_number: 'B-1' }),
      b.locationId
    );
    // B replays its own event: it must compare against B's row, not A's.
    const replay = await service.apply(
      b.tenantId,
      'fiscal.document.created',
      created(b.tenantId, b.locationId, { invoice_number: 'B-1' }),
      b.locationId
    );
    expect(replay).toEqual({ result: 'unchanged' });
    expect((await rows(a.tenantId))[0].invoiceNumber).toBe('A-1');
    expect((await rows(b.tenantId))[0].invoiceNumber).toBe('B-1');
  });

  it('refuses a payload tenant that is not the authenticated device tenant', async () => {
    const a = await makeTenant();
    const b = await makeTenant();
    const res = await service.apply(
      a.tenantId,
      'fiscal.document.created',
      created(b.tenantId, a.locationId),
      a.locationId
    );
    expect(res).toMatchObject({ result: 'refused', code: 'SYNC_EVENT_TENANT_MISMATCH' });
    expect(await rows(a.tenantId)).toHaveLength(0);
    expect(await rows(b.tenantId)).toHaveLength(0);
  });

  it('refuses a location other than the device location', async () => {
    const a = await makeTenant();
    const other = await makeTenant();
    const res = await service.apply(
      a.tenantId,
      'fiscal.document.created',
      created(a.tenantId, other.locationId),
      a.locationId
    );
    expect(res).toMatchObject({ result: 'refused', code: 'SYNC_EVENT_LOCATION_MISMATCH' });
    expect(await rows(a.tenantId)).toHaveLength(0);
  });

  it('refuses a location that belongs to another tenant even for an unbound device', async () => {
    const a = await makeTenant();
    const other = await makeTenant();
    const res = await service.apply(
      a.tenantId,
      'fiscal.document.created',
      created(a.tenantId, other.locationId),
      undefined
    );
    expect(res).toMatchObject({ result: 'rejected' });
    expect(await rows(a.tenantId)).toHaveLength(0);
  });

  it('mirrors a terminal failure as failed_terminal with its reason and no invoice number', async () => {
    const { tenantId, locationId } = await makeTenant();
    const res = await service.apply(
      tenantId,
      'fiscal.document.failed',
      failed(tenantId, locationId),
      locationId
    );
    expect(res).toEqual({ result: 'stored' });
    const [row] = await rows(tenantId);
    expect(row).toMatchObject({
      status: 'failed_terminal',
      invoiceNumber: null,
      lastError: 'PFR: invalid tax label',
      totalAmountMinor: 120000,
    });
    expect(row.issuedAt.toISOString()).toBe('2026-12-08T09:59:59.000Z');
  });

  it('a replayed failure is a no-op', async () => {
    const { tenantId, locationId } = await makeTenant();
    const ev = failed(tenantId, locationId);
    await service.apply(tenantId, 'fiscal.document.failed', ev, locationId);
    expect(await service.apply(tenantId, 'fiscal.document.failed', ev, locationId)).toEqual({
      result: 'unchanged',
    });
    expect(await rows(tenantId)).toHaveLength(1);
  });

  it('a late failure never downgrades a succeeded document', async () => {
    const { tenantId, locationId } = await makeTenant();
    await service.apply(
      tenantId,
      'fiscal.document.created',
      created(tenantId, locationId),
      locationId
    );
    const res = await service.apply(
      tenantId,
      'fiscal.document.failed',
      failed(tenantId, locationId),
      locationId
    );
    expect(res).toEqual({ result: 'unchanged' });
    const [row] = await rows(tenantId);
    expect(row.status).toBe('succeeded');
    expect(row.invoiceNumber).toBe('XYZ-1');
    expect(row.lastError).toBeNull();
  });

  it('a success after a mirrored failure upgrades that tenant row only', async () => {
    const a = await makeTenant();
    const b = await makeTenant();
    await service.apply(
      a.tenantId,
      'fiscal.document.failed',
      failed(a.tenantId, a.locationId),
      a.locationId
    );
    await service.apply(
      b.tenantId,
      'fiscal.document.failed',
      failed(b.tenantId, b.locationId),
      b.locationId
    );
    const res = await service.apply(
      b.tenantId,
      'fiscal.document.created',
      created(b.tenantId, b.locationId, { invoice_number: 'B-OK' }),
      b.locationId
    );
    expect(res).toEqual({ result: 'stored' });
    const [rowB] = await rows(b.tenantId);
    expect(rowB).toMatchObject({ status: 'succeeded', invoiceNumber: 'B-OK', lastError: null });
    const [rowA] = await rows(a.tenantId);
    expect(rowA).toMatchObject({ status: 'failed_terminal', invoiceNumber: null });
  });

  it('an Advance keeps the real order id and its gateway key apart, with the issuing employee', async () => {
    const { tenantId, locationId } = await makeTenant();
    const advId = randomUUID();
    const employeeId = randomUUID();
    await service.apply(
      tenantId,
      'fiscal.document.created',
      created(tenantId, locationId, {
        id: 'c'.repeat(32),
        invoice_type: 'Advance',
        order_id: advId,
        order_key: 'advance:' + advId,
        employee_id: employeeId,
        invoice_number: 'ADV-1',
      }),
      locationId
    );
    const [row] = await rows(tenantId, 'c'.repeat(32));
    expect(row).toMatchObject({
      invoiceType: 'Advance',
      orderId: advId,
      orderKey: 'advance:' + advId,
      employeeId,
    });
  });

  it('a failed Refund keeps its referent', async () => {
    const { tenantId, locationId } = await makeTenant();
    await service.apply(
      tenantId,
      'fiscal.document.failed',
      failed(tenantId, locationId, {
        id: 'd'.repeat(32),
        transaction_type: 'Refund',
        referent_document_number: 'XYZ-1',
      }),
      locationId
    );
    const [row] = await rows(tenantId, 'd'.repeat(32));
    expect(row).toMatchObject({ status: 'failed_terminal', referentDocumentNumber: 'XYZ-1' });
  });

  it('a Refund keeps its referent and is stored as Refund', async () => {
    const { tenantId, locationId } = await makeTenant();
    await service.apply(
      tenantId,
      'fiscal.document.created',
      created(tenantId, locationId, {
        id: 'b'.repeat(32),
        transaction_type: 'Refund',
        invoice_number: 'R-1',
        referent_document_number: 'XYZ-1',
      }),
      locationId
    );
    const [row] = await rows(tenantId, 'b'.repeat(32));
    expect(row).toMatchObject({ transactionType: 'Refund', referentDocumentNumber: 'XYZ-1' });
  });
});
