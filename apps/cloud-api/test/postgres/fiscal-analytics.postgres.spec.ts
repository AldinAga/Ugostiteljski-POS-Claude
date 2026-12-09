import { randomUUID } from 'crypto';
import { sql } from 'drizzle-orm';
import { NotFoundException } from '@nestjs/common';
import { FiscalAnalyticsService } from '../../src/modules/analytics/fiscal-analytics.service';
import { closePostgresTestDb, getPostgresTestDb } from './db';

/**
 * The fiscal read endpoints against real SQL: every query is tenant-scoped, and the location
 * the client names is a filter that must belong to the authenticated tenant, not authorization.
 */
describe('FiscalAnalyticsService (real SQL)', () => {
  let db: Awaited<ReturnType<typeof getPostgresTestDb>>;
  let service: FiscalAnalyticsService;

  async function makeTenant(tz = 'UTC'): Promise<{ tenantId: string; locationId: string }> {
    const tenantId = randomUUID();
    await db.execute(
      sql`insert into tenants (id, name, slug) values (${tenantId}, 'fa', ${'fa-' + tenantId})`
    );
    const le: any = await db.execute(
      sql`insert into legal_entities (tenant_id, name, address, is_default)
          values (${tenantId}, 'Firma', '{}'::jsonb, true) returning id`
    );
    const locationId = randomUUID();
    await db.execute(
      sql`insert into locations (id, tenant_id, legal_entity_id, name, code, timezone)
          values (${locationId}, ${tenantId}, ${le.rows[0].id}, 'Lokal', ${'L-' + locationId.slice(0, 8)}, ${tz})`
    );
    return { tenantId, locationId };
  }

  async function doc(
    t: { tenantId: string; locationId: string },
    o: {
      issuedAt: string;
      invoiceType?: string;
      transactionType?: string;
      status?: string;
      total?: number;
      number?: string | null;
      tax?: unknown;
    }
  ) {
    const status = o.status ?? 'succeeded';
    const number =
      o.number === undefined ? (status === 'succeeded' ? randomUUID() : null) : o.number;
    await db.execute(sql`
      insert into fiscal_documents
        (tenant_id, location_id, gateway_document_id, invoice_type, transaction_type, status,
         total_amount_minor, invoice_number, issued_at, tax_items)
      values (${t.tenantId}, ${t.locationId}, ${randomUUID().replace(/-/g, '')},
        ${o.invoiceType ?? 'Normal'}, ${o.transactionType ?? 'Sale'}, ${status},
        ${o.total ?? 1000}, ${number}, ${o.issuedAt}::timestamptz,
        ${o.tax === undefined ? null : JSON.stringify(o.tax)}::jsonb)`);
  }

  beforeAll(async () => {
    db = await getPostgresTestDb();
    service = new FiscalAnalyticsService(db as any);
  });
  afterAll(async () => {
    await closePostgresTestDb();
  });

  describe('listDocuments', () => {
    it("never returns another tenant's rows, even with that tenant's location id", async () => {
      const a = await makeTenant();
      const b = await makeTenant();
      await doc(a, { issuedAt: '2026-12-01T10:00:00Z', number: 'A-1' });
      await doc(b, { issuedAt: '2026-12-01T10:00:00Z', number: 'B-1' });

      const own = await service.listDocuments({ tenantId: a.tenantId, locationId: a.locationId });
      expect(own.rows.map((r) => r.invoiceNumber)).toEqual(['A-1']);

      // A's token asking for B's location: indistinguishable from a location that does not exist.
      await expect(
        service.listDocuments({ tenantId: a.tenantId, locationId: b.locationId })
      ).rejects.toBeInstanceOf(NotFoundException);
    });

    it('filters by type and status, newest first', async () => {
      const t = await makeTenant();
      await doc(t, { issuedAt: '2026-12-01T10:00:00Z', number: 'N-1' });
      await doc(t, { issuedAt: '2026-12-02T10:00:00Z', number: 'R-1', transactionType: 'Refund' });
      await doc(t, { issuedAt: '2026-12-03T10:00:00Z', status: 'failed_terminal' });

      const all = await service.listDocuments({ tenantId: t.tenantId, locationId: t.locationId });
      expect(all.rows.map((r) => r.status)).toEqual(['failed_terminal', 'succeeded', 'succeeded']);

      const failed = await service.listDocuments({
        tenantId: t.tenantId,
        locationId: t.locationId,
        status: 'failed_terminal',
      });
      expect(failed.rows).toHaveLength(1);
      expect(failed.rows[0].invoiceNumber).toBeNull();

      const refunds = await service.listDocuments({
        tenantId: t.tenantId,
        locationId: t.locationId,
        transactionType: 'Refund',
      });
      expect(refunds.rows.map((r) => r.invoiceNumber)).toEqual(['R-1']);
    });

    it('pages with a cursor without skipping or repeating a row', async () => {
      const t = await makeTenant();
      for (let i = 0; i < 5; i++) {
        // two rows share a timestamp: the id tiebreak has to carry the cursor
        await doc(t, { issuedAt: `2026-12-0${1 + Math.floor(i / 2)}T10:00:00Z`, number: `N-${i}` });
      }
      const seen: string[] = [];
      let cursor: string | undefined;
      for (let page = 0; page < 5; page++) {
        const res = await service.listDocuments({
          tenantId: t.tenantId,
          locationId: t.locationId,
          limit: 2,
          cursor,
        });
        seen.push(...res.rows.map((r) => r.invoiceNumber as string));
        cursor = res.nextCursor ?? undefined;
        if (!cursor) break;
      }
      expect([...seen].sort()).toEqual(['N-0', 'N-1', 'N-2', 'N-3', 'N-4']);
    });

    it('applies from/to in the location timezone, not UTC', async () => {
      const t = await makeTenant('Europe/Belgrade');
      // 23:30 UTC on Dec 1 is 00:30 on Dec 2 in Belgrade (UTC+1)
      await doc(t, { issuedAt: '2026-12-01T23:30:00Z', number: 'LATE' });
      const dec1 = await service.listDocuments({
        tenantId: t.tenantId,
        locationId: t.locationId,
        from: '2026-12-01',
        to: '2026-12-01',
      });
      expect(dec1.rows).toHaveLength(0);
      const dec2 = await service.listDocuments({
        tenantId: t.tenantId,
        locationId: t.locationId,
        from: '2026-12-02',
        to: '2026-12-02',
      });
      expect(dec2.rows.map((r) => r.invoiceNumber)).toEqual(['LATE']);
    });

    it('refuses a malformed cursor', async () => {
      const t = await makeTenant();
      await expect(
        service.listDocuments({ tenantId: t.tenantId, locationId: t.locationId, cursor: '%%%' })
      ).rejects.toThrow(/kursor/i);
    });
  });

  describe('summary', () => {
    it('counts and sums per day by type, tax by label, refund total and failures, tenant-scoped', async () => {
      const a = await makeTenant();
      const b = await makeTenant();
      const tax = [
        { label: 'A', amount: 20 },
        { label: 'B', amount: 5.5 },
      ];
      await doc(a, { issuedAt: '2026-12-01T10:00:00Z', total: 1000, tax });
      await doc(a, {
        issuedAt: '2026-12-01T11:00:00Z',
        total: 500,
        tax: [{ label: 'A', amount: 10 }],
      });
      await doc(a, {
        issuedAt: '2026-12-01T12:00:00Z',
        total: 300,
        transactionType: 'Refund',
        tax: [{ label: 'A', amount: 5 }],
      });
      await doc(a, { issuedAt: '2026-12-01T13:00:00Z', total: 700, status: 'failed_terminal' });
      await doc(a, { issuedAt: '2026-12-02T10:00:00Z', total: 200, invoiceType: 'Copy' });
      // another tenant's document in the same window must not leak into A's numbers
      await doc(b, {
        issuedAt: '2026-12-01T10:00:00Z',
        total: 99999,
        tax: [{ label: 'A', amount: 1 }],
      });

      const res = await service.summary({
        tenantId: a.tenantId,
        locationId: a.locationId,
        from: '2026-12-01',
        to: '2026-12-02',
      });

      expect(res.rows).toEqual(
        expect.arrayContaining([
          {
            date: '2026-12-01',
            invoiceType: 'Normal',
            transactionType: 'Sale',
            status: 'succeeded',
            count: 2,
            totalMinor: 1500,
          },
          {
            date: '2026-12-01',
            invoiceType: 'Normal',
            transactionType: 'Refund',
            status: 'succeeded',
            count: 1,
            totalMinor: 300,
          },
          {
            date: '2026-12-01',
            invoiceType: 'Normal',
            transactionType: 'Sale',
            status: 'failed_terminal',
            count: 1,
            totalMinor: 700,
          },
          {
            date: '2026-12-02',
            invoiceType: 'Copy',
            transactionType: 'Sale',
            status: 'succeeded',
            count: 1,
            totalMinor: 200,
          },
        ])
      );
      expect(res.rows).toHaveLength(4);
      expect(res.refundTotalMinor).toBe(300);
      expect(res.failedCount).toBe(1);
      expect(res.tax).toEqual(
        expect.arrayContaining([
          { label: 'A', transactionType: 'Sale', amount: 30 },
          { label: 'B', transactionType: 'Sale', amount: 5.5 },
          { label: 'A', transactionType: 'Refund', amount: 5 },
        ])
      );
      expect(res.tax).toHaveLength(3);
    });

    it('a location of another tenant is a 404, not an empty report', async () => {
      const a = await makeTenant();
      const b = await makeTenant();
      await expect(
        service.summary({
          tenantId: a.tenantId,
          locationId: b.locationId,
          from: '2026-12-01',
          to: '2026-12-02',
        })
      ).rejects.toBeInstanceOf(NotFoundException);
    });

    it('the tenant predicate holds on its own: a foreign-tenant row on this location is not counted', async () => {
      // The location predicate alone would imply tenant scope only while no row is ever stamped
      // with a tenant that does not own its location. Prove the tenant predicate is not riding
      // on that assumption (defence in depth: the FK does not tie the two together).
      const a = await makeTenant();
      const b = await makeTenant();
      await doc(a, { issuedAt: '2026-12-01T10:00:00Z', total: 500 });
      await doc(
        { tenantId: b.tenantId, locationId: a.locationId },
        {
          issuedAt: '2026-12-01T11:00:00Z',
          total: 99999,
        }
      );
      const res = await service.summary({
        tenantId: a.tenantId,
        locationId: a.locationId,
        from: '2026-12-01',
        to: '2026-12-01',
      });
      expect(res.rows.reduce((s, r) => s + r.totalMinor, 0)).toBe(500);
      const list = await service.listDocuments({ tenantId: a.tenantId, locationId: a.locationId });
      expect(list.rows).toHaveLength(1);
    });

    it('survives a tax item whose amount is not a number', async () => {
      const t = await makeTenant();
      await doc(t, {
        issuedAt: '2026-12-01T10:00:00Z',
        tax: [
          { label: 'A', amount: 'n/a' },
          { label: 'A', amount: 2 },
        ],
      });
      const res = await service.summary({
        tenantId: t.tenantId,
        locationId: t.locationId,
        from: '2026-12-01',
        to: '2026-12-01',
      });
      expect(res.tax).toEqual([{ label: 'A', transactionType: 'Sale', amount: 2 }]);
    });
  });
});
