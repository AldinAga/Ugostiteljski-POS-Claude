-- Feature #9 (demo tenant): marks the tenants a salesperson creates from central
-- admin so they can be reset or deleted in one click. `is_demo` is the ONLY thing
-- the reset/delete endpoints trust -- it is read under a row lock and a real tenant
-- (is_demo = false, the default for every existing row) is refused with 409.
-- `demo_seeded_at` / `demo_seed_version` record when and with which generator
-- version the demo data was last written, so the central-admin list can show
-- "last reset" and a later generator change can be detected.

ALTER TABLE "tenants" ADD COLUMN IF NOT EXISTS "is_demo" boolean DEFAULT false NOT NULL;
--> statement-breakpoint
ALTER TABLE "tenants" ADD COLUMN IF NOT EXISTS "demo_seeded_at" timestamp with time zone;
--> statement-breakpoint
ALTER TABLE "tenants" ADD COLUMN IF NOT EXISTS "demo_seed_version" integer;
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "tenants_is_demo_idx" ON "tenants" ("is_demo") WHERE "is_demo" = true;
