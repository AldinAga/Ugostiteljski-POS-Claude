-- Second step of split by items (see 0063): payment_allocations.tenant_id becomes NOT NULL, and the
-- amount CHECK is validated. Kept apart from 0063 so a release that is rolled back or still rolling
-- out never meets a NOT NULL it cannot satisfy: since 0063 the BEFORE INSERT trigger fills
-- tenant_id from the payment, so an insert that omits it still lands with the right tenant.
--
-- The backfill is repeated first, for rows a not-yet-updated instance inserted between the two
-- migrations without the trigger having been in place (it cannot happen once 0063 ran, but this
-- file must not depend on the order in which a deploy was paused).
--
-- VALIDATE only tells the truth about history: if an old zero or negative allocation exists, the
-- constraint stays NOT VALID (it already guards new rows) and a notice says so, instead of failing
-- the whole migration on data nobody can fix automatically. Re-runnable.
UPDATE "payment_allocations" AS pa
SET "tenant_id" = p."tenant_id"
FROM "payments" AS p
WHERE pa."payment_id" = p."id" AND pa."tenant_id" IS NULL;
--> statement-breakpoint
ALTER TABLE "payment_allocations" ALTER COLUMN "tenant_id" SET NOT NULL;
--> statement-breakpoint
DO $$
BEGIN
  ALTER TABLE "payment_allocations" VALIDATE CONSTRAINT "payment_allocations_amount_positive";
EXCEPTION WHEN check_violation THEN
  RAISE NOTICE 'payment_allocations_amount_positive left NOT VALID: older rows have amount_minor <= 0';
END $$;
