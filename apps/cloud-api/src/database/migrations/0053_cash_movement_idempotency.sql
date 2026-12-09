-- Idempotency key for cash movements, so a repeated cash-out cannot pay the cashier twice.
--
-- Background: the till records the cash payout of a storno as a `refund` cash movement. A lost
-- response or a second tap re-sent the request and the cloud had no way to tell it from a second
-- refund, so it wrote a second movement (and the drawer count was short by the amount). The till
-- worked around it with a note marker and a re-read of the open shift, which only sees the shift
-- that is open now.
--
-- Shape: an optional `idempotency_key` plus the owning `tenant_id`, both NULL on every row that
-- exists today and on every keyless movement. UNIQUE (tenant_id, idempotency_key) is the claim:
-- the insert uses ON CONFLICT DO NOTHING against it and a repeat reads back the ORIGINAL row.
-- NULLs are distinct in a unique index, so keyless rows never collide and no partial predicate is
-- needed. The key is scoped to the tenant (not the shift) on purpose: a refund document id is
-- unique, and a repeat that arrives after the shift changed must still find the first payout.
-- cash_movements has no tenant column of its own (the tenant is reached through the session), so
-- tenant_id is only filled for keyed rows; the CHECK keeps the two columns in step.

ALTER TABLE "cash_movements" ADD COLUMN IF NOT EXISTS "tenant_id" uuid REFERENCES "tenants"("id") ON DELETE CASCADE;
--> statement-breakpoint
ALTER TABLE "cash_movements" ADD COLUMN IF NOT EXISTS "idempotency_key" varchar(100);
--> statement-breakpoint
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'cash_movements_idempotency_pair_chk'
  ) THEN
    ALTER TABLE "cash_movements"
      ADD CONSTRAINT "cash_movements_idempotency_pair_chk"
      CHECK (("idempotency_key" IS NULL) = ("tenant_id" IS NULL));
  END IF;
END $$;
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "cash_movements_tenant_idempotency_key_idx"
  ON "cash_movements" USING btree ("tenant_id", "idempotency_key");
