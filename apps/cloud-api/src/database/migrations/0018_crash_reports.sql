-- crash_reports — server-side storage for the client crash-reporting feature
-- (docs/crash-reporting.md). One row per incident, upserted by the ingest
-- route (`POST /api/v1/telemetry/crash`, a later task) on conflict.
--
-- Dedupe key is (app, app_version, fingerprint) — deliberately NOT
-- (app, fingerprint) as the contract's payload shape might imply. Without
-- app_version, an incident fixed in one release and reintroduced in a later
-- one is indistinguishable from one continuous incident, and the row's
-- first_seen_at would keep claiming it never stopped. See PLAN.md B0/R2.
--
-- Two samples per row, not one mutable slot:
--   - first_* — written on INSERT, never updated after.
--   - last_*  — refreshed on every accepted report for this key.
-- A single mutable slot loses evidence either way it's written: overwriting
-- destroys the original occurrence's stack/route/environment, and
-- preserving-only-first hides environment drift (a message that legitimately
-- changes shape, e.g. "Order 4821 not found" -> "Order 9137 not found" under
-- the same fingerprint, since the fingerprint normalizes digit runs).
-- error_name/error_message live on BOTH samples for the same reason.
--
-- "first"/"last" here mean *received*, not *occurred*: first_reported_at /
-- last_reported_at are the server's receipt clock and are authoritative for
-- ordering and retention. first_seen_at / last_seen_at mirror the client's
-- occurredAt and are informational only — a POS tablet's clock is not
-- trustworthy (queued reports can arrive hours after the fact, and a report
-- queued before one already stored can arrive after it). Never order or
-- prune on the *_seen_at / *_occurred_at columns.
--
-- report_count counts *stored* reports, not raw occurrences: the client
-- already collapses repeated queued crashes with the same composite key into
-- one stored report before sending
-- (apps/pos-web/src/utils/crashReporter.ts and its four siblings), so three
-- offline crashes on one till produce a single increment here, not three.
-- Calling this column occurrence_count would be a lie in both the column
-- name and the UI.
--
-- No tenant_id: the crash-report payload deliberately carries none (no
-- userId, employeeId, tenantId or deviceId either — see
-- docs/crash-reporting.md "What the payload deliberately does not
-- contain"). Do not let a future migration add a nullable tenant_id column
-- here "for consistency" — it would always be null and would misrepresent
-- this table as tenant-scoped when it structurally cannot be.
--
-- No tombstone on delete: the retention job (PLAN.md B3, a later task)
-- hard-deletes rows past the cutoff. A tombstone table fed by this same
-- anonymous, unauthenticated endpoint would itself be unbounded, trading a
-- bounded storage problem for an unbounded one. An incident silent for
-- longer than the retention window is deleted and reappears with
-- report_count = 1 if it recurs; because app_version is part of the dedupe
-- key, a genuine regression in a later release becomes a new row regardless
-- of what a tombstone might have recorded.
DO $$ BEGIN
 CREATE TYPE "public"."crash_report_app" AS ENUM('pos-web', 'kds-web', 'admin-web', 'central-admin-web', 'owner-mobile');
EXCEPTION
 WHEN duplicate_object THEN null;
END $$;
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "crash_reports" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"app" "crash_report_app" NOT NULL,
	"app_version" varchar(50) NOT NULL,
	"fingerprint" varchar(8) NOT NULL,
	"report_count" integer DEFAULT 1 NOT NULL,
	"first_error_name" varchar(200) NOT NULL,
	"first_error_message" text NOT NULL,
	"first_stack" text,
	"first_component_stack" text,
	"first_route" varchar(500) NOT NULL,
	"first_user_agent" varchar(256),
	"first_viewport" jsonb,
	"first_online" boolean,
	"first_occurred_at" timestamp with time zone NOT NULL,
	"last_error_name" varchar(200) NOT NULL,
	"last_error_message" text NOT NULL,
	"last_stack" text,
	"last_component_stack" text,
	"last_route" varchar(500) NOT NULL,
	"last_user_agent" varchar(256),
	"last_viewport" jsonb,
	"last_online" boolean,
	"last_occurred_at" timestamp with time zone NOT NULL,
	"first_seen_at" timestamp with time zone NOT NULL,
	"last_seen_at" timestamp with time zone NOT NULL,
	"first_reported_at" timestamp with time zone DEFAULT now() NOT NULL,
	"last_reported_at" timestamp with time zone DEFAULT now() NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
-- The B0 dedupe key. The ingest route's ON CONFLICT target.
CREATE UNIQUE INDEX IF NOT EXISTS "crash_reports_dedupe_idx" ON "crash_reports" USING btree ("app","app_version","fingerprint");--> statement-breakpoint
-- Default list ordering for the read routes (PLAN.md B4/R3): receipt clock,
-- with `id` as a deterministic tie-breaker so keyset pagination stays stable
-- while rows are being inserted concurrently.
CREATE INDEX IF NOT EXISTS "crash_reports_list_idx" ON "crash_reports" USING btree ("last_reported_at" DESC NULLS LAST,"id" DESC NULLS LAST);--> statement-breakpoint
-- Separate leading-column index for the retention job's pruning scan
-- (PLAN.md B3): batched `WHERE last_reported_at < :cutoff` deletes, 1000 rows
-- at a time. Kept distinct from crash_reports_list_idx (whose leading column
-- would already serve an inequality scan) so the pruning access path does
-- not depend on the list-ordering index's shape if that index is ever
-- changed for the UI's benefit.
CREATE INDEX IF NOT EXISTS "crash_reports_last_reported_at_idx" ON "crash_reports" USING btree ("last_reported_at");
