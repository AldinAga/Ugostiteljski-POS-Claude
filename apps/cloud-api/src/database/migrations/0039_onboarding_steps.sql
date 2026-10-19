-- First-run wizard progress ("Prvo pokretanje"): which setup steps a freshly provisioned
-- restaurant has finished or skipped. The primary key (tenant_id, step_key) is the claim that
-- makes every step idempotent: the wizard writes a row with INSERT ... ON CONFLICT, and only the
-- caller whose statement actually produced a row performs the step's side effect, so a double
-- press or two open tabs cannot create the same location, stations or menu twice.
--
-- status is 'done' or 'skipped' only; "pending" is the absence of a row, never a stored value, so
-- progress can never claim a step happened that no one performed. A 'skipped' row may later be
-- upgraded to 'done' (the card stays reachable), never the other way round.
--
-- result_ref holds a short reference to what the step created (the location id for 'location',
-- the chosen mode for 'menu'); it is NULL when the step created nothing.
--
-- Rows go with the tenant (ON DELETE CASCADE), the same as every other tenant-owned table.
CREATE TABLE IF NOT EXISTS "onboarding_steps" (
  "tenant_id" uuid NOT NULL,
  "step_key" varchar(40) NOT NULL,
  "status" varchar(10) NOT NULL,
  "result_ref" varchar(100),
  "completed_at" timestamp with time zone DEFAULT now() NOT NULL,
  CONSTRAINT "onboarding_steps_pk" PRIMARY KEY ("tenant_id", "step_key")
);
--> statement-breakpoint
DO $$ BEGIN
  ALTER TABLE "onboarding_steps"
    ADD CONSTRAINT "onboarding_steps_tenant_id_tenants_id_fk"
    FOREIGN KEY ("tenant_id") REFERENCES "tenants"("id") ON DELETE CASCADE;
EXCEPTION
  WHEN duplicate_object THEN NULL;
END $$;
--> statement-breakpoint
DO $$ BEGIN
  ALTER TABLE "onboarding_steps"
    ADD CONSTRAINT "onboarding_steps_status_check"
    CHECK ("status" IN ('done', 'skipped'));
EXCEPTION
  WHEN duplicate_object THEN NULL;
END $$;
