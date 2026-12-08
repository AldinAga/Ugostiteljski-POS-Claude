import { randomUUID } from 'crypto';
import { sql } from 'drizzle-orm';
import { closePostgresTestDb, getPostgresTestDb, readMigrationFiles } from './db';

/**
 * Migration 0051 (fiscal_documents mirror). The unit specs cannot see any of this: a fake DB
 * never evaluates a UNIQUE index, a CHECK or an ON CONFLICT clause, which is exactly what
 * keeps a replayed gateway event from creating a second fiscal document.
 */
describe('fiscal_documents mirror (0051)', () => {
  let db: Awaited<ReturnType<typeof getPostgresTestDb>>;

  async function makeTenant(): Promise<string> {
    const id = randomUUID();
    await db.execute(sql`insert into tenants (id, name, slug) values (${id}, 'fm', ${'fm-' + id})`);
    return id;
  }

  async function makeLocation(tenantId: string): Promise<string> {
    const le: any = await db.execute(
      sql`insert into legal_entities (tenant_id, name, address, is_default)
          values (${tenantId}, 'Firma', '{}'::jsonb, true) returning id`
    );
    const id = randomUUID();
    await db.execute(
      sql`insert into locations (id, tenant_id, legal_entity_id, name, code)
          values (${id}, ${tenantId}, ${le.rows[0].id}, 'Lokal', ${'L-' + id.slice(0, 8)})`
    );
    return id;
  }

  async function insertDoc(
    tenantId: string,
    locationId: string,
    o: {
      gatewayDocumentId?: string;
      invoiceType?: string;
      transactionType?: string;
      status?: string;
      total?: number;
      invoiceNumber?: string | null;
    } = {}
  ) {
    const invoiceNumber = o.invoiceNumber === undefined ? 'ABC-1' : o.invoiceNumber;
    return db.execute(sql`
      insert into fiscal_documents
        (tenant_id, location_id, gateway_document_id, invoice_type, transaction_type, status,
         total_amount_minor, invoice_number, issued_at)
      values (${tenantId}, ${locationId}, ${o.gatewayDocumentId ?? randomUUID().replace(/-/g, '')},
        ${o.invoiceType ?? 'Normal'}, ${o.transactionType ?? 'Sale'}, ${o.status ?? 'succeeded'},
        ${o.total ?? 1000}, ${invoiceNumber}, now())`);
  }

  async function refusal(p: Promise<unknown>): Promise<string> {
    const err: any = await p.then(
      () => null,
      (e) => e
    );
    expect(err).not.toBeNull();
    // drizzle wraps the driver error: the constraint name is on .cause
    return `${err.message} ${err.cause?.message ?? ''}`;
  }

  beforeAll(async () => {
    db = await getPostgresTestDb();
  });

  afterAll(async () => {
    await closePostgresTestDb();
  });

  it('re-applying the migration is a no-op (IF NOT EXISTS)', async () => {
    const mig = readMigrationFiles().find((m) => m.tag === '0051_fiscal_documents_mirror');
    expect(mig).toBeDefined();
    for (const stmt of mig!.statements) await db.execute(sql.raw(stmt));
  });

  it('refuses a second row for the same (tenant, gateway_document_id)', async () => {
    const t = await makeTenant();
    const loc = await makeLocation(t);
    const gid = randomUUID().replace(/-/g, '');
    await insertDoc(t, loc, { gatewayDocumentId: gid });
    expect(await refusal(insertDoc(t, loc, { gatewayDocumentId: gid }))).toMatch(
      /fiscal_documents_tenant_gateway_doc_idx|unique/i
    );
  });

  it('lets two tenants hold the same gateway_document_id', async () => {
    const [a, b] = [await makeTenant(), await makeTenant()];
    const [la, lb] = [await makeLocation(a), await makeLocation(b)];
    const gid = randomUUID().replace(/-/g, '');
    await insertDoc(a, la, { gatewayDocumentId: gid });
    await expect(insertDoc(b, lb, { gatewayDocumentId: gid })).resolves.toBeDefined();
  });

  it('refuses a succeeded document without an invoice number, accepts a failed one without', async () => {
    const t = await makeTenant();
    const loc = await makeLocation(t);
    expect(await refusal(insertDoc(t, loc, { invoiceNumber: null }))).toMatch(
      /fiscal_documents_succeeded_number_chk|check/i
    );
    await expect(
      insertDoc(t, loc, { status: 'failed_terminal', invoiceNumber: null })
    ).resolves.toBeDefined();
  });

  it.each([
    ['invoice_type', { invoiceType: 'Bogus' }],
    ['transaction_type', { transactionType: 'Void' }],
    ['status', { status: 'pending' }],
    ['total', { total: -1 }],
  ])('refuses a bad %s', async (_name, o) => {
    const t = await makeTenant();
    const loc = await makeLocation(t);
    expect(await refusal(insertDoc(t, loc, o))).toMatch(/check/i);
  });

  it('is removed with its tenant', async () => {
    const t = await makeTenant();
    const loc = await makeLocation(t);
    await insertDoc(t, loc);
    await db.execute(sql`delete from tenants where id = ${t}`);
    const left: any = await db.execute(
      sql`select count(*)::int as n from fiscal_documents where tenant_id = ${t}`
    );
    expect(left.rows[0].n).toBe(0);
  });
});
