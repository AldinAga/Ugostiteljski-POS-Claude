-- Per-location fiscal settings, first user: the storno approval threshold (2026-12-13).
--
-- A fiscal storno above this amount needs a supervisor PIN at the till (0054). The number is
-- chosen in the cloud admin and enforced by the site gateway, so the cloud keeps two counters:
-- `version` (bumped by every admin write, in one atomic upsert) and `applied_version` (the version
-- the gateway acknowledged storing). version > coalesce(applied_version, 0) means "the gateway
-- has not caught up yet". No row for a location means threshold 0 (no approval needed), the
-- behaviour before this table existed, so no backfill. updated_by has no FK, like
-- fiscal_documents.employee_id: the employee may be deactivated or removed later. The CHECKs keep
-- the acknowledgement from ever running ahead of the version or being 0.
CREATE TABLE IF NOT EXISTS "fiscal_location_settings" (
  "tenant_id" uuid NOT NULL REFERENCES "tenants"("id") ON DELETE CASCADE,
  "location_id" uuid NOT NULL REFERENCES "locations"("id") ON DELETE CASCADE,
  "storno_approval_threshold_minor" integer NOT NULL DEFAULT 0,
  "version" integer NOT NULL DEFAULT 0,
  "updated_by" uuid,
  "updated_at" timestamp with time zone NOT NULL DEFAULT now(),
  "applied_version" integer,
  "applied_at" timestamp with time zone,
  CONSTRAINT "fiscal_location_settings_pk" PRIMARY KEY ("tenant_id", "location_id"),
  CONSTRAINT "fiscal_location_settings_threshold_chk" CHECK ("storno_approval_threshold_minor" BETWEEN 0 AND 2147483647),
  CONSTRAINT "fiscal_location_settings_version_chk" CHECK ("version" >= 0),
  CONSTRAINT "fiscal_location_settings_applied_chk" CHECK ("applied_version" IS NULL OR ("applied_version" >= 1 AND "applied_version" <= "version"))
);
