-- Add composite unique index on (tenant_id, email) for employees table
-- This enforces tenant-scoped uniqueness for employee email addresses

DO $$ BEGIN
 ALTER TABLE "employees" DROP CONSTRAINT IF EXISTS "employees_email_tenant_idx";
EXCEPTION
 WHEN undefined_object THEN null;
END $$;
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "employees_email_tenant_idx" ON "employees" USING btree ("tenant_id","email");