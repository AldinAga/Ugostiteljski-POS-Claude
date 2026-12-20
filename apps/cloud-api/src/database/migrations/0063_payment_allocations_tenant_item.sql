-- Split by items (2026-12-19): a bill can be paid line by line, so "how much of this line is paid"
-- is now a question the database answers on every payment: SUM(payment_allocations.amount_minor)
-- over CAPTURED payments, per order_item_id. Three things that question needs:
--
--  * payment_allocations.tenant_id. order_items has no tenant column, so every item-balance
--    predicate would otherwise reach the tenant only through orders. Added NULLABLE here and
--    backfilled from the owning payment (payment_id is NOT NULL with a cascading FK, so every row
--    has one). A BEFORE INSERT trigger fills it from the payment when an insert leaves it out, so
--    the previous release (rolling deploy, or a rollback of the code) keeps inserting allocations
--    without a tenant and they still land correctly. NOT NULL follows in 0064, once the trigger is
--    what guarantees it.
--  * An index on (tenant_id, order_item_id) for that SUM.
--  * CHECK amount_minor > 0: an allocation of nothing or of a negative amount can only distort the
--    sum. Added NOT VALID on purpose: it guards every new row without re-checking (and failing on)
--    history that predates it; 0064 validates it when the history is clean.
--
-- There is deliberately NO per-item counter column: what a line may still take depends on the whole
-- bill (an order-level discount is spread over the lines, a whole-amount payment lowers what is
-- left), so a counter would be rewritten on every discount, item void and payment void. The balance
-- is derived from captured payments, so a voided payment frees its allocations by itself.
--
-- Re-runnable: IF NOT EXISTS / guarded / CREATE OR REPLACE.
ALTER TABLE "payment_allocations" ADD COLUMN IF NOT EXISTS "tenant_id" uuid;
--> statement-breakpoint
UPDATE "payment_allocations" AS pa
SET "tenant_id" = p."tenant_id"
FROM "payments" AS p
WHERE pa."payment_id" = p."id" AND pa."tenant_id" IS NULL;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION "payment_allocations_fill_tenant"() RETURNS trigger AS $$
BEGIN
  IF NEW."tenant_id" IS NULL THEN
    SELECT p."tenant_id" INTO NEW."tenant_id" FROM "payments" AS p WHERE p."id" = NEW."payment_id";
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;
--> statement-breakpoint
DROP TRIGGER IF EXISTS "payment_allocations_fill_tenant_trg" ON "payment_allocations";
--> statement-breakpoint
CREATE TRIGGER "payment_allocations_fill_tenant_trg"
  BEFORE INSERT ON "payment_allocations"
  FOR EACH ROW EXECUTE FUNCTION "payment_allocations_fill_tenant"();
--> statement-breakpoint
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'payment_allocations_tenant_id_tenants_id_fk'
  ) THEN
    ALTER TABLE "payment_allocations"
      ADD CONSTRAINT "payment_allocations_tenant_id_tenants_id_fk"
      FOREIGN KEY ("tenant_id") REFERENCES "tenants"("id") ON DELETE CASCADE;
  END IF;
END $$;
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "payment_allocations_tenant_item_idx"
  ON "payment_allocations" ("tenant_id", "order_item_id");
--> statement-breakpoint
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'payment_allocations_amount_positive'
  ) THEN
    ALTER TABLE "payment_allocations"
      ADD CONSTRAINT "payment_allocations_amount_positive" CHECK ("amount_minor" > 0) NOT VALID;
  END IF;
END $$;
