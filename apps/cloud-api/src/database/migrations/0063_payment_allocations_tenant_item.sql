-- Split by items (2026-12-19): a bill can be paid line by line, so "how much of this line is paid"
-- is now a question the database answers on every payment: SUM(payment_allocations.amount_minor)
-- over CAPTURED payments, per order_item_id. Three things that question needs:
--
--  * payment_allocations.tenant_id. order_items has no tenant column, so every item-balance
--    predicate would otherwise reach the tenant only through orders. Backfilled from the owning
--    payment (payment_id is NOT NULL with a cascading FK, so every row has one), then NOT NULL.
--  * An index on (tenant_id, order_item_id) for that SUM.
--  * CHECK amount_minor > 0: an allocation of nothing or of a negative amount can only distort the
--    sum. Added NOT VALID on purpose: it guards every new row without re-checking (and failing on)
--    history that predates it; nothing in seed/demo/test data writes a zero.
--
-- There is deliberately NO per-item counter column: what a line may still take depends on the whole
-- bill (an order-level discount is spread over all lines), so a counter would have to be rewritten
-- on every discount, item void and payment void. The balance is derived from captured payments, so
-- a voided payment frees its allocations by itself.
--
-- Re-runnable: IF NOT EXISTS / guarded.
ALTER TABLE "payment_allocations" ADD COLUMN IF NOT EXISTS "tenant_id" uuid;
--> statement-breakpoint
UPDATE "payment_allocations" AS pa
SET "tenant_id" = p."tenant_id"
FROM "payments" AS p
WHERE pa."payment_id" = p."id" AND pa."tenant_id" IS NULL;
--> statement-breakpoint
ALTER TABLE "payment_allocations" ALTER COLUMN "tenant_id" SET NOT NULL;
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
