import { Inject, Injectable, NotFoundException } from '@nestjs/common';
import { and, desc, eq, gte, lt, lte, or } from 'drizzle-orm';
import {
  type CrashReportDetail,
  type CrashReportListItem,
  type CrashReportListResponse,
  type CrashReportSample,
  type CrashReportViewport,
  createPaginatedResponse,
  decodeCrashReportCursor,
  encodeCrashReportCursor,
} from '@pos/contracts';
import * as schema from '../../database/schema';

export interface CrashReportListParams {
  /** `crash_reports.app` enum value. */
  app?: string;
  /** Inclusive lower bound on `last_reported_at` (server receipt clock), ISO 8601. */
  from?: string;
  /** Inclusive upper bound on `last_reported_at` (server receipt clock), ISO 8601. */
  to?: string;
  /** Opaque keyset cursor from a previous page's `next_cursor`. */
  cursor?: string;
  limit?: number;
}

const DEFAULT_LIMIT = 20;
const MAX_LIMIT = 100;

/**
 * Handles `/central/crash-reports` (list) and `/central/crash-reports/:id`
 * (detail) — the read side of `crash_reports` (Task 1's schema, Task 2's
 * ingest route). Read-only: this table is written exclusively by
 * `CrashReportService` (`apps/cloud-api/src/modules/telemetry/`).
 *
 * Ordering/pagination is keyset, not offset, unlike every other
 * `/central/*` list route — PLAN.md R4 point 5: `crash_reports` is inserted
 * into continuously (any device anywhere can trigger an upsert at any time),
 * so an offset-paged page 3 would skip or repeat incidents as rows are
 * inserted between requests. Default and only supported order is
 * `last_reported_at DESC, id DESC`, matching `crash_reports_list_idx`
 * exactly (Task 1) — `id` is a deterministic tie-breaker so two rows with
 * the same receipt timestamp still page stably.
 *
 * Time filters (`from`/`to`) apply to `last_reported_at`, the SERVER receipt
 * clock — not `occurredAt`/`first_seen_at`/`last_seen_at`, the CLIENT clock,
 * which is untrusted (a POS tablet's clock is a real offender; see
 * docs/crash-reporting.md).
 */
@Injectable()
export class CentralCrashReportService {
  constructor(@Inject('DRIZZLE_DB') private readonly db: any) {}

  async list(params: CrashReportListParams): Promise<CrashReportListResponse> {
    const limit = Math.min(Math.max(params.limit ?? DEFAULT_LIMIT, 1), MAX_LIMIT);

    const filters: any[] = [];
    if (params.app) filters.push(eq(schema.crashReports.app, params.app as any));
    if (params.from) filters.push(gte(schema.crashReports.lastReportedAt, new Date(params.from)));
    if (params.to) filters.push(lte(schema.crashReports.lastReportedAt, new Date(params.to)));

    // An undecodable cursor (garbage, stale format, foreign resource) degrades
    // to "start over from the first page" rather than a 500 or an exception
    // escaping the request handler — same posture the generic codec's
    // validatePaginationParams documents.
    const cursorPosition = params.cursor ? decodeCrashReportCursor(params.cursor) : null;
    if (cursorPosition) {
      const cursorTimestamp = new Date(cursorPosition.lastReportedAt);
      filters.push(
        or(
          lt(schema.crashReports.lastReportedAt, cursorTimestamp),
          and(
            eq(schema.crashReports.lastReportedAt, cursorTimestamp),
            lt(schema.crashReports.id, cursorPosition.id)
          )
        )
      );
    }

    const where =
      filters.length === 0 ? undefined : filters.length === 1 ? filters[0] : and(...filters);

    // Fetch one extra row to know whether there is a next page without a
    // separate COUNT query on every request.
    const rows = await this.db
      .select()
      .from(schema.crashReports)
      .where(where)
      .orderBy(desc(schema.crashReports.lastReportedAt), desc(schema.crashReports.id))
      .limit(limit + 1);

    const hasMore = rows.length > limit;
    const page = hasMore ? rows.slice(0, limit) : rows;
    const items: CrashReportListItem[] = page.map((row: any) => this.toListItem(row));

    const last = page[page.length - 1];
    const nextCursor =
      hasMore && last
        ? encodeCrashReportCursor({
            lastReportedAt: this.toIso(last.lastReportedAt),
            id: last.id,
          })
        : undefined;

    return createPaginatedResponse(items, { hasMore, nextCursor });
  }

  async getById(id: string): Promise<CrashReportDetail> {
    const [row] = await this.db
      .select()
      .from(schema.crashReports)
      .where(eq(schema.crashReports.id, id))
      .limit(1);

    if (!row) {
      throw new NotFoundException(`Crash report ${id} not found`);
    }

    return this.toDetail(row);
  }

  private toListItem(row: any): CrashReportListItem {
    return {
      id: row.id,
      app: row.app,
      appVersion: row.appVersion,
      message: row.lastErrorMessage,
      reportCount: row.reportCount,
      firstSeenAt: this.toIso(row.firstSeenAt),
      lastSeenAt: this.toIso(row.lastSeenAt),
      firstReportedAt: this.toIso(row.firstReportedAt),
      lastReportedAt: this.toIso(row.lastReportedAt),
    };
  }

  private toDetail(row: any): CrashReportDetail {
    return {
      id: row.id,
      app: row.app,
      appVersion: row.appVersion,
      fingerprint: row.fingerprint,
      reportCount: row.reportCount,
      firstSeenAt: this.toIso(row.firstSeenAt),
      lastSeenAt: this.toIso(row.lastSeenAt),
      firstReportedAt: this.toIso(row.firstReportedAt),
      lastReportedAt: this.toIso(row.lastReportedAt),
      createdAt: this.toIso(row.createdAt),
      firstReceived: this.toSample(row, 'first'),
      lastReceived: this.toSample(row, 'last'),
    };
  }

  private toSample(row: any, prefix: 'first' | 'last'): CrashReportSample {
    return {
      errorName: row[`${prefix}ErrorName`],
      errorMessage: row[`${prefix}ErrorMessage`],
      stack: row[`${prefix}Stack`] ?? null,
      componentStack: row[`${prefix}ComponentStack`] ?? null,
      route: row[`${prefix}Route`],
      userAgent: row[`${prefix}UserAgent`] ?? null,
      viewport: this.toViewport(row[`${prefix}Viewport`]),
      online: row[`${prefix}Online`] ?? null,
      occurredAt: this.toIso(row[`${prefix}OccurredAt`]),
    };
  }

  /**
   * `first_viewport`/`last_viewport` are `jsonb`, stored verbatim by the
   * ingest route's already-validated DTO — this is a defensive re-check on
   * the way out, not re-validation, in case a row predates a future shape
   * change.
   */
  private toViewport(value: unknown): CrashReportViewport | null {
    if (
      value &&
      typeof value === 'object' &&
      typeof (value as any).width === 'number' &&
      typeof (value as any).height === 'number'
    ) {
      return { width: (value as any).width, height: (value as any).height };
    }
    return null;
  }

  private toIso(value: Date | string): string {
    return value instanceof Date ? value.toISOString() : new Date(value).toISOString();
  }
}
