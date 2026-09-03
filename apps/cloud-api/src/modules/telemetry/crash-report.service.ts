/**
 * Ingest for POST /api/v1/telemetry/crash (docs/crash-reporting.md, PLAN.md B2).
 */
import { Inject, Injectable } from '@nestjs/common';
import { sql } from 'drizzle-orm';
import * as schema from '../../database/schema';
import { redactText } from '../../common/logging/redaction';
import { CrashReportDto } from './crash-report.dto';
import { capRoute, templateRoute } from './route-template';

/** Redacts every free-text field the client sent, server-side, before it is
 * templated/stored/logged. docs/crash-reporting.md: "the client redacts,
 * but the server must not trust that it did" — this is layer 3 of the three
 * layers that doc describes (allowlist at construction, route templating,
 * denylist at the sink), applied with the SAME vocabulary as
 * common/logging/redaction.ts, not a second one. */
function redactReport(dto: CrashReportDto) {
  const templatedRoute = capRoute(templateRoute(dto.context.route));
  return {
    errorName: dto.error.name, // format-bound by the DTO regex; no free text to redact
    errorMessage: redactText(dto.error.message),
    stack: dto.error.stack === undefined ? null : redactText(dto.error.stack),
    componentStack: dto.componentStack === undefined ? null : redactText(dto.componentStack),
    route: templatedRoute,
    userAgent: dto.context.userAgent === undefined ? null : redactText(dto.context.userAgent),
    viewport: dto.context.viewport ?? null,
    online: dto.context.online ?? null,
    occurredAt: new Date(dto.occurredAt),
  };
}

@Injectable()
export class CrashReportService {
  constructor(@Inject('DRIZZLE_DB') private readonly db: any) {}

  /**
   * Upserts on the B0 dedupe key `(app, app_version, fingerprint)`
   * (crash_reports_dedupe_idx — see Task 1's migration/schema).
   *
   * PLAN.md R4 point 4: "the ON CONFLICT DO UPDATE must guard the sample
   * columns (only overwrite when the incoming receipt time is newer) while
   * the counter and window widening apply unconditionally. Two simultaneous
   * reports must not leave a sample from the older one."
   *
   * All of this happens in ONE atomic `INSERT ... ON CONFLICT DO UPDATE`
   * statement — never a JS read-modify-write (this repo's stated convention;
   * see kds.service.ts / payment.service.ts's `sql`${col} + 1`` pattern for
   * counters elsewhere). Concretely, on conflict:
   *
   *   - `report_count`            → unconditional `+ 1` (atomic in SQL).
   *   - `first_seen_at`           → unconditional `LEAST` (client-clock window
   *                                  widening; informational only, per Task 1).
   *   - `last_seen_at`            → unconditional `GREATEST` (same window).
   *   - `last_reported_at`        → `GREATEST(excluded.last_reported_at,
   *                                  current)` — mathematically identical to
   *                                  "only advance if the incoming receipt
   *                                  time is newer", which is exactly the
   *                                  guard R4 point 4 asks for; GREATEST is
   *                                  usable here because the column is a
   *                                  comparable timestamp.
   *   - every `last_*` SAMPLE field (text/jsonb/boolean — not comparable via
   *     GREATEST) → `CASE WHEN excluded.last_reported_at > current
   *     last_reported_at THEN excluded.<col> ELSE current.<col> END`, the
   *     same condition as `last_reported_at`'s own GREATEST, so the sample
   *     and its timestamp always move together and a concurrently-committing
   *     OLDER report can never leave a newer-looking `last_reported_at`
   *     paired with an older sample (the race R4 point 4 exists to close).
   *   - `first_reported_at` and every `first_*` sample column are absent
   *     from the `DO UPDATE SET` clause entirely — they are written ONLY by
   *     the `INSERT` branch and are immutable afterwards (Task 1's schema
   *     comment: "first-received sample, immutable").
   *
   * Returns `{ isNewIncident }` — not used by the route's response today
   * (the contract just returns 202) but kept for the dedupe-vs-insert test
   * to assert against without a second query.
   *
   * `receivedAt` defaults to `new Date()` — the real server receipt clock.
   * It is an explicit parameter (not read internally) purely so tests can
   * control it directly and prove the R4 point 4 guard (an older report's
   * sample can never overwrite a newer one) without needing genuine thread
   * concurrency, which a single Node process cannot exercise meaningfully
   * for one Postgres statement anyway — the atomicity guarantee here comes
   * from Postgres's `ON CONFLICT DO UPDATE` executing as one statement, not
   * from anything in this file.
   */
  async upsert(
    dto: CrashReportDto,
    receivedAt: Date = new Date()
  ): Promise<{ isNewIncident: boolean }> {
    const sample = redactReport(dto);
    const now = receivedAt;

    const rows = await this.db
      .insert(schema.crashReports)
      .values({
        app: dto.app,
        appVersion: dto.appVersion,
        fingerprint: dto.fingerprint,

        firstErrorName: sample.errorName,
        firstErrorMessage: sample.errorMessage,
        firstStack: sample.stack,
        firstComponentStack: sample.componentStack,
        firstRoute: sample.route,
        firstUserAgent: sample.userAgent,
        firstViewport: sample.viewport,
        firstOnline: sample.online,
        firstOccurredAt: sample.occurredAt,

        lastErrorName: sample.errorName,
        lastErrorMessage: sample.errorMessage,
        lastStack: sample.stack,
        lastComponentStack: sample.componentStack,
        lastRoute: sample.route,
        lastUserAgent: sample.userAgent,
        lastViewport: sample.viewport,
        lastOnline: sample.online,
        lastOccurredAt: sample.occurredAt,

        firstSeenAt: sample.occurredAt,
        lastSeenAt: sample.occurredAt,
        firstReportedAt: now,
        lastReportedAt: now,
      })
      .onConflictDoUpdate({
        target: [
          schema.crashReports.app,
          schema.crashReports.appVersion,
          schema.crashReports.fingerprint,
        ],
        set: {
          reportCount: sql`${schema.crashReports.reportCount} + 1`,

          // Unconditional window widening (client clock — informational only).
          firstSeenAt: sql`LEAST(${schema.crashReports.firstSeenAt}, excluded.first_seen_at)`,
          lastSeenAt: sql`GREATEST(${schema.crashReports.lastSeenAt}, excluded.last_seen_at)`,

          // Guarded: only advance if this report's receipt time is strictly
          // newer than what's stored — never let an older, concurrently-
          // committing report win. GREATEST is the guard for the timestamp
          // column itself; CASE WHEN (same condition) is the guard for every
          // non-comparable "latest sample" column below.
          lastReportedAt: sql`GREATEST(${schema.crashReports.lastReportedAt}, excluded.last_reported_at)`,
          lastErrorName: sql`CASE WHEN excluded.last_reported_at > ${schema.crashReports.lastReportedAt} THEN excluded.last_error_name ELSE ${schema.crashReports.lastErrorName} END`,
          lastErrorMessage: sql`CASE WHEN excluded.last_reported_at > ${schema.crashReports.lastReportedAt} THEN excluded.last_error_message ELSE ${schema.crashReports.lastErrorMessage} END`,
          lastStack: sql`CASE WHEN excluded.last_reported_at > ${schema.crashReports.lastReportedAt} THEN excluded.last_stack ELSE ${schema.crashReports.lastStack} END`,
          lastComponentStack: sql`CASE WHEN excluded.last_reported_at > ${schema.crashReports.lastReportedAt} THEN excluded.last_component_stack ELSE ${schema.crashReports.lastComponentStack} END`,
          lastRoute: sql`CASE WHEN excluded.last_reported_at > ${schema.crashReports.lastReportedAt} THEN excluded.last_route ELSE ${schema.crashReports.lastRoute} END`,
          lastUserAgent: sql`CASE WHEN excluded.last_reported_at > ${schema.crashReports.lastReportedAt} THEN excluded.last_user_agent ELSE ${schema.crashReports.lastUserAgent} END`,
          lastViewport: sql`CASE WHEN excluded.last_reported_at > ${schema.crashReports.lastReportedAt} THEN excluded.last_viewport ELSE ${schema.crashReports.lastViewport} END`,
          lastOnline: sql`CASE WHEN excluded.last_reported_at > ${schema.crashReports.lastReportedAt} THEN excluded.last_online ELSE ${schema.crashReports.lastOnline} END`,
          lastOccurredAt: sql`CASE WHEN excluded.last_reported_at > ${schema.crashReports.lastReportedAt} THEN excluded.last_occurred_at ELSE ${schema.crashReports.lastOccurredAt} END`,

          // first_* / first_reported_at deliberately absent — immutable after insert.
        },
      })
      .returning({ reportCount: schema.crashReports.reportCount });

    const reportCount: number | undefined = rows?.[0]?.reportCount;
    return { isNewIncident: reportCount === 1 };
  }
}
