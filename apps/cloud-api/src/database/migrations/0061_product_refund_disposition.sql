-- What happens to the goods when a closed bill is refunded in full: written off or put back on stock.
--
-- Background: the cost snapshot (0058) is reversed on a full-bill storno, and the owner decided that
-- the outcome of the goods is a property of the article (docs/superpowers/specs/
-- cogs-average-cost-design.md, 3.2 and decision 3). Food that was cooked and handed over is not
-- stocked again, so the default is 'written_off'; a bottled drink can be set to 'restocked'.
-- The flag is read when the storno happens and copied into the reversal row, so changing it later
-- does not rewrite a storno that is already booked.
--
-- Re-apply: the column and the CHECK are both guarded.

ALTER TABLE "products" ADD COLUMN IF NOT EXISTS "refund_disposition" varchar(20) DEFAULT 'written_off' NOT NULL;
--> statement-breakpoint
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'products_refund_disposition_chk'
  ) THEN
    ALTER TABLE "products"
      ADD CONSTRAINT "products_refund_disposition_chk"
      CHECK ("refund_disposition" IN ('written_off', 'restocked'));
  END IF;
END
$$;
