-- Add shift_roster_entries and shifts — employee working-period tracking as
-- its own entity, deliberately independent of cash_sessions (a cash session
-- is about a till, a shift is about a person's working period; see the
-- design doc this migration was specified by,
-- docs/superpowers/plans/2026-09-14-c2-shifts.md, "Open Questions #3").
--
-- Two tables, not one: shift_roster_entries is the PLAN (written ahead of
-- time by a manager, may go unfulfilled), shifts is the FACT (what actually
-- happened, created at clock-in). Collapsing them into one table cannot
-- represent "scheduled but nobody showed up" or "worked, but nobody
-- scheduled it" without fabricating rows — see the design doc's Brainstorm
-- section, Shape B.
--
-- FK style: this codebase's 0014+ migrations add foreign keys via a
-- separate ALTER TABLE ... ADD CONSTRAINT wrapped in a DO/EXCEPTION guard
-- (see 0021_notification_webhook_endpoints.sql), not inline REFERENCES in
-- CREATE TABLE — followed here rather than the design doc's own draft SQL,
-- which was inline, to match the pattern the rest of 0014+ actually uses.

DO $$ BEGIN
 CREATE TYPE "shift_roster_status" AS ENUM('scheduled', 'fulfilled', 'no_show', 'cancelled');
EXCEPTION
 WHEN duplicate_object THEN null;
END $$;
--> statement-breakpoint
DO $$ BEGIN
 CREATE TYPE "shift_status" AS ENUM('open', 'closed');
EXCEPTION
 WHEN duplicate_object THEN null;
END $$;
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "shift_roster_entries" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
  "tenant_id" uuid NOT NULL,
  "location_id" uuid NOT NULL,
  "employee_id" uuid NOT NULL,
  "role_id" uuid,
  "scheduled_start" timestamp with time zone NOT NULL,
  "scheduled_end" timestamp with time zone NOT NULL,
  "status" "shift_roster_status" NOT NULL DEFAULT 'scheduled',
  "note" text,
  "created_by_employee_id" uuid,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL,
  "updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "shifts" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
  "tenant_id" uuid NOT NULL,
  "location_id" uuid NOT NULL,
  "employee_id" uuid NOT NULL,
  "roster_entry_id" uuid,
  "role_id" uuid,
  "status" "shift_status" NOT NULL DEFAULT 'open',
  "clock_in_at" timestamp with time zone DEFAULT now() NOT NULL,
  "clock_out_at" timestamp with time zone,
  "opened_by_employee_id" uuid,
  "closed_by_employee_id" uuid,
  "note" text,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL,
  "updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
DO $$ BEGIN
 ALTER TABLE "shift_roster_entries"
   ADD CONSTRAINT "shift_roster_entries_tenant_id_tenants_id_fk"
   FOREIGN KEY ("tenant_id") REFERENCES "tenants"("id")
   ON DELETE cascade ON UPDATE no action;
EXCEPTION
 WHEN duplicate_object THEN null;
END $$;
--> statement-breakpoint
DO $$ BEGIN
 ALTER TABLE "shift_roster_entries"
   ADD CONSTRAINT "shift_roster_entries_location_id_locations_id_fk"
   FOREIGN KEY ("location_id") REFERENCES "locations"("id")
   ON DELETE restrict ON UPDATE no action;
EXCEPTION
 WHEN duplicate_object THEN null;
END $$;
--> statement-breakpoint
DO $$ BEGIN
 ALTER TABLE "shift_roster_entries"
   ADD CONSTRAINT "shift_roster_entries_employee_id_employees_id_fk"
   FOREIGN KEY ("employee_id") REFERENCES "employees"("id")
   ON DELETE cascade ON UPDATE no action;
EXCEPTION
 WHEN duplicate_object THEN null;
END $$;
--> statement-breakpoint
DO $$ BEGIN
 ALTER TABLE "shift_roster_entries"
   ADD CONSTRAINT "shift_roster_entries_role_id_roles_id_fk"
   FOREIGN KEY ("role_id") REFERENCES "roles"("id")
   ON DELETE set null ON UPDATE no action;
EXCEPTION
 WHEN duplicate_object THEN null;
END $$;
--> statement-breakpoint
DO $$ BEGIN
 ALTER TABLE "shift_roster_entries"
   ADD CONSTRAINT "shift_roster_entries_created_by_employee_id_employees_id_fk"
   FOREIGN KEY ("created_by_employee_id") REFERENCES "employees"("id")
   ON DELETE set null ON UPDATE no action;
EXCEPTION
 WHEN duplicate_object THEN null;
END $$;
--> statement-breakpoint
DO $$ BEGIN
 ALTER TABLE "shifts"
   ADD CONSTRAINT "shifts_tenant_id_tenants_id_fk"
   FOREIGN KEY ("tenant_id") REFERENCES "tenants"("id")
   ON DELETE cascade ON UPDATE no action;
EXCEPTION
 WHEN duplicate_object THEN null;
END $$;
--> statement-breakpoint
DO $$ BEGIN
 ALTER TABLE "shifts"
   ADD CONSTRAINT "shifts_location_id_locations_id_fk"
   FOREIGN KEY ("location_id") REFERENCES "locations"("id")
   ON DELETE restrict ON UPDATE no action;
EXCEPTION
 WHEN duplicate_object THEN null;
END $$;
--> statement-breakpoint
DO $$ BEGIN
 ALTER TABLE "shifts"
   ADD CONSTRAINT "shifts_employee_id_employees_id_fk"
   FOREIGN KEY ("employee_id") REFERENCES "employees"("id")
   ON DELETE restrict ON UPDATE no action;
EXCEPTION
 WHEN duplicate_object THEN null;
END $$;
--> statement-breakpoint
DO $$ BEGIN
 ALTER TABLE "shifts"
   ADD CONSTRAINT "shifts_roster_entry_id_shift_roster_entries_id_fk"
   FOREIGN KEY ("roster_entry_id") REFERENCES "shift_roster_entries"("id")
   ON DELETE set null ON UPDATE no action;
EXCEPTION
 WHEN duplicate_object THEN null;
END $$;
--> statement-breakpoint
DO $$ BEGIN
 ALTER TABLE "shifts"
   ADD CONSTRAINT "shifts_role_id_roles_id_fk"
   FOREIGN KEY ("role_id") REFERENCES "roles"("id")
   ON DELETE set null ON UPDATE no action;
EXCEPTION
 WHEN duplicate_object THEN null;
END $$;
--> statement-breakpoint
DO $$ BEGIN
 ALTER TABLE "shifts"
   ADD CONSTRAINT "shifts_opened_by_employee_id_employees_id_fk"
   FOREIGN KEY ("opened_by_employee_id") REFERENCES "employees"("id")
   ON DELETE set null ON UPDATE no action;
EXCEPTION
 WHEN duplicate_object THEN null;
END $$;
--> statement-breakpoint
DO $$ BEGIN
 ALTER TABLE "shifts"
   ADD CONSTRAINT "shifts_closed_by_employee_id_employees_id_fk"
   FOREIGN KEY ("closed_by_employee_id") REFERENCES "employees"("id")
   ON DELETE set null ON UPDATE no action;
EXCEPTION
 WHEN duplicate_object THEN null;
END $$;
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "shift_roster_entries_tenant_idx"
  ON "shift_roster_entries" USING btree ("tenant_id");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "shift_roster_entries_location_start_idx"
  ON "shift_roster_entries" USING btree ("location_id", "scheduled_start");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "shift_roster_entries_employee_start_idx"
  ON "shift_roster_entries" USING btree ("employee_id", "scheduled_start");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "shifts_tenant_idx"
  ON "shifts" USING btree ("tenant_id");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "shifts_location_status_idx"
  ON "shifts" USING btree ("location_id", "status");
--> statement-breakpoint
-- Enforcement, not documentation: at most one OPEN shift per employee per
-- tenant. The clock-in INSERT is the concurrency guard — a second concurrent
-- clock-in for the same employee fails this constraint instead of racing a
-- read-then-insert check, the same claim idiom PaymentService.closeCashSession
-- uses for cash sessions (see payment.service.ts around line 414).
CREATE UNIQUE INDEX IF NOT EXISTS "shifts_one_open_per_employee_idx"
  ON "shifts" USING btree ("tenant_id", "employee_id")
  WHERE "status" = 'open';
