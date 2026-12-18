-- The storno threshold the till actually confirmed (2026-12-18, admin request).
--
-- fiscal_location_settings keeps the CURRENT threshold and its version (0056). The admin also
-- needs to show what the till enforces right now, which differs from the current value while a
-- newer version waits for the gateway to pull it. applied_threshold_minor is the threshold of
-- applied_version, written in the same UPDATE that records the acknowledgement, so the two can
-- never describe different versions. NULL until the first acknowledgement.
--
-- Backfill: rows already acknowledged at their current version have the confirmed value in
-- threshold_minor. Rows acknowledged at an older version stay NULL (the older value was never
-- stored, and a guess would be reported as a till-confirmed fact); the next acknowledgement
-- fills them. Re-runnable: the column is guarded and the backfill only touches NULLs.
ALTER TABLE "fiscal_location_settings"
  ADD COLUMN IF NOT EXISTS "applied_threshold_minor" integer
  CONSTRAINT "fiscal_location_settings_applied_threshold_chk"
  CHECK ("applied_threshold_minor" IS NULL OR "applied_threshold_minor" BETWEEN 0 AND 2147483647);
--> statement-breakpoint
UPDATE "fiscal_location_settings"
  SET "applied_threshold_minor" = "storno_approval_threshold_minor"
  WHERE "applied_threshold_minor" IS NULL
    AND "applied_version" IS NOT NULL
    AND "applied_version" = "version";
