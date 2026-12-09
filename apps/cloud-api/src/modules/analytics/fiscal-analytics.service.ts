import {
  BadRequestException,
  Inject,
  Injectable,
  InternalServerErrorException,
  NotFoundException,
} from '@nestjs/common';
import { and, desc, eq, sql } from 'drizzle-orm';
import * as schema from '../../database/schema';

export interface FiscalDocumentFilters {
  tenantId: string;
  /** A filter the client names; it must be a location of `tenantId` (404 otherwise). */
  locationId: string;
  /** YYYY-MM-DD, inclusive, read in the location's time zone. */
  from?: string;
  to?: string;
  invoiceType?: string;
  transactionType?: string;
  status?: string;
  cursor?: string;
  limit?: number;
}

export interface FiscalSummaryFilters {
  tenantId: string;
  locationId: string;
  from: string;
  to: string;
}

export interface FiscalSummaryRow {
  date: string;
  invoiceType: string;
  transactionType: string;
  status: string;
  count: number;
  totalMinor: number;
}

const DEFAULT_LIMIT = 50;
const MAX_LIMIT = 200;
/** Postgres class 22 covers the invalid-time-zone errors `AT TIME ZONE` raises. */
const PG_INVALID_TIMEZONE_ERROR_CODES = new Set(['22023', '22009']);
const CURSOR_RE = /^(\d{4}-\d{2}-\d{2}T[\d:.]+Z)\|([0-9a-f-]{36})$/i;

/**
 * Read model over fiscal_documents (the gateway's documents, mirrored by FiscalMirrorService).
 * Read-only. Every statement carries the authenticated tenant; the location is checked against
 * that tenant first, because a client-supplied location id is a filter, not authorization.
 */
@Injectable()
export class FiscalAnalyticsService {
  constructor(@Inject('DRIZZLE_DB') private readonly db: any) {}

  async listDocuments(f: FiscalDocumentFilters) {
    const tz = await this.locationTimezone(f.tenantId, f.locationId);
    const limit = Math.min(Math.max(f.limit ?? DEFAULT_LIMIT, 1), MAX_LIMIT);
    const fd = schema.fiscalDocuments;

    const predicates = [eq(fd.tenantId, f.tenantId), eq(fd.locationId, f.locationId)];
    if (f.from) predicates.push(sql`(${fd.issuedAt} AT TIME ZONE ${tz})::date >= ${f.from}::date`);
    if (f.to) predicates.push(sql`(${fd.issuedAt} AT TIME ZONE ${tz})::date <= ${f.to}::date`);
    if (f.invoiceType) predicates.push(eq(fd.invoiceType, f.invoiceType));
    if (f.transactionType) predicates.push(eq(fd.transactionType, f.transactionType));
    if (f.status) predicates.push(eq(fd.status, f.status));
    if (f.cursor) {
      const m = CURSOR_RE.exec(Buffer.from(f.cursor, 'base64url').toString('utf8'));
      if (!m) throw new BadRequestException('Nevažeći kursor.');
      predicates.push(sql`(${fd.issuedAt}, ${fd.id}) < (${m[1]}::timestamptz, ${m[2]}::uuid)`);
    }

    const rows: any[] = await this.run(() =>
      this.db
        .select({
          id: fd.id,
          gatewayDocumentId: fd.gatewayDocumentId,
          orderId: fd.orderId,
          invoiceType: fd.invoiceType,
          transactionType: fd.transactionType,
          status: fd.status,
          totalAmountMinor: fd.totalAmountMinor,
          invoiceNumber: fd.invoiceNumber,
          referentDocumentNumber: fd.referentDocumentNumber,
          sdcDateTime: fd.sdcDateTime,
          cashier: fd.cashier,
          payments: fd.payments,
          taxItems: fd.taxItems,
          issuedAt: fd.issuedAt,
          lastError: fd.lastError,
        })
        .from(fd)
        .where(and(...predicates))
        .orderBy(desc(fd.issuedAt), desc(fd.id))
        .limit(limit + 1)
    );

    const page = rows.slice(0, limit);
    const last = page[page.length - 1];
    const nextCursor =
      rows.length > limit && last
        ? Buffer.from(`${(last.issuedAt as Date).toISOString()}|${last.id}`).toString('base64url')
        : null;
    return { rows: page, nextCursor };
  }

  async summary(f: FiscalSummaryFilters) {
    const tz = await this.locationTimezone(f.tenantId, f.locationId);
    const scope = sql`fd.tenant_id = ${f.tenantId} AND fd.location_id = ${f.locationId}
      AND (fd.issued_at AT TIME ZONE ${tz})::date >= ${f.from}::date
      AND (fd.issued_at AT TIME ZONE ${tz})::date <= ${f.to}::date`;

    const [perDay, tax] = await this.run(() =>
      Promise.all([
        this.db.execute(sql`
          SELECT (fd.issued_at AT TIME ZONE ${tz})::date::text AS date,
                 fd.invoice_type, fd.transaction_type, fd.status,
                 count(*)::int AS n, coalesce(sum(fd.total_amount_minor), 0)::bigint AS total
          FROM fiscal_documents fd
          WHERE ${scope}
          GROUP BY 1, 2, 3, 4
          ORDER BY 1, 2, 3, 4`),
        // `amount` is whatever the PFR reported for the tax label (not minor units), so it is
        // summed as-is and returned as a number the consumer must not read as minor units.
        this.db.execute(sql`
          SELECT item ->> 'label' AS label, fd.transaction_type,
                 sum(CASE WHEN jsonb_typeof(item -> 'amount') = 'number'
                          THEN (item ->> 'amount')::numeric END)::float8 AS amount
          FROM fiscal_documents fd,
               jsonb_array_elements(CASE WHEN jsonb_typeof(fd.tax_items) = 'array'
                                         THEN fd.tax_items ELSE '[]'::jsonb END) item
          WHERE ${scope} AND fd.status = 'succeeded'
          GROUP BY 1, 2
          HAVING sum(CASE WHEN jsonb_typeof(item -> 'amount') = 'number'
                          THEN (item ->> 'amount')::numeric END) IS NOT NULL
          ORDER BY 1, 2`),
      ])
    );

    const rows: FiscalSummaryRow[] = perDay.rows.map((r: any) => ({
      date: r.date,
      invoiceType: r.invoice_type,
      transactionType: r.transaction_type,
      status: r.status,
      count: Number(r.n),
      totalMinor: Number(r.total),
    }));
    return {
      rows,
      tax: tax.rows.map((r: any) => ({
        label: r.label,
        transactionType: r.transaction_type,
        amount: Number(r.amount),
      })),
      refundTotalMinor: rows
        .filter((r) => r.transactionType === 'Refund' && r.status === 'succeeded')
        .reduce((s, r) => s + r.totalMinor, 0),
      failedCount: rows
        .filter((r) => r.status === 'failed_terminal')
        .reduce((s, r) => s + r.count, 0),
    };
  }

  /** The location's zone, or 404: a location of another tenant must look like none at all. */
  private async locationTimezone(tenantId: string, locationId: string): Promise<string> {
    const rows = await this.db
      .select({ timezone: schema.locations.timezone })
      .from(schema.locations)
      .where(and(eq(schema.locations.id, locationId), eq(schema.locations.tenantId, tenantId)))
      .limit(1);
    if (rows.length === 0) throw new NotFoundException('Lokacija nije pronađena.');
    return rows[0].timezone;
  }

  private async run<T>(fn: () => Promise<T>): Promise<T> {
    try {
      return await fn();
    } catch (error: any) {
      const code = error?.code ?? error?.cause?.code;
      if (code && PG_INVALID_TIMEZONE_ERROR_CODES.has(code)) {
        throw new InternalServerErrorException(
          'Lokacija ima nevažeću vremensku zonu (locations.timezone) — obratite se administratoru da je ispravi.'
        );
      }
      throw error;
    }
  }
}
