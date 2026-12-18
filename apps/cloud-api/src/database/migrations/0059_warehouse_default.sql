-- Default warehouse per location, so a sale never deducts stock from "the first active warehouse".
--
-- Background: the COGS snapshot (docs/superpowers/specs/cogs-average-cost-design.md, 3.1 and
-- decision 13) must know which warehouse a sold ingredient leaves. Until now the first active
-- warehouse of the location was picked with no ORDER BY, which is arbitrary once a location has
-- two. A location now has at most one default warehouse; with no default, a lone active warehouse
-- is still unambiguous and is used, and anything else is reported as no_warehouse instead of
-- being guessed.
--
-- The partial unique index is the guard against two defaults on one location (a concurrent
-- "make this the default" loses on it instead of leaving two). Backfill: the only active warehouse
-- of a location becomes its default; locations with several active warehouses stay without one
-- until the owner chooses (no silent guess). Only warehouses that are not yet default are
-- touched, so a re-apply changes nothing.
-- Re-apply: every statement is guarded.

ALTER TABLE "warehouses" ADD COLUMN IF NOT EXISTS "is_default" boolean DEFAULT false NOT NULL;
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "warehouses_default_per_location_idx"
  ON "warehouses" USING btree ("tenant_id", "location_id") WHERE "is_default";
--> statement-breakpoint
UPDATE "warehouses" AS w
SET "is_default" = true
WHERE w."is_active"
  AND NOT w."is_default"
  AND w."location_id" IS NOT NULL
  AND NOT EXISTS (
    SELECT 1 FROM "warehouses" AS d
    WHERE d."tenant_id" = w."tenant_id" AND d."location_id" = w."location_id" AND d."is_default"
  )
  AND (
    SELECT count(*) FROM "warehouses" AS x
    WHERE x."tenant_id" = w."tenant_id" AND x."location_id" = w."location_id" AND x."is_active"
  ) = 1;
