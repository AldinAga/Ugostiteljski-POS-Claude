-- Fiscal training mode (owner decision relayed 2026-12-28). Three additive pieces, re-runnable:
-- 1) fiscal_location_settings.fiscal_training_closed_at: set once, by the first REAL fiscal receipt of a
--    location, never cleared. The gateway keeps it locally too, but a reinstall loses that copy, so the
--    cloud holds the permanent record and hands it back with the provider mode the gateway already pulls.
-- 2) orders.receipt_kind (fiscal | training | non_fiscal): training is outside turnover and VAT,
--    non_fiscal is turnover but not fiscal VAT. Existing rows are fiscal, which is what they were.
-- 3) permission fiscal.training.manage: catalog row only. It is granted to NO role; the owner system
--    role alone holds it (RbacService treats it as owner-only, so the admin bypass does not apply).
ALTER TABLE "fiscal_location_settings" ADD COLUMN IF NOT EXISTS "fiscal_training_closed_at" timestamp with time zone;
--> statement-breakpoint
ALTER TABLE "fiscal_location_settings" ADD COLUMN IF NOT EXISTS "fiscal_training_first_document_id" varchar(100);
--> statement-breakpoint
ALTER TABLE "orders" ADD COLUMN IF NOT EXISTS "receipt_kind" varchar(16) NOT NULL DEFAULT 'fiscal';
--> statement-breakpoint
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'orders_receipt_kind_chk') THEN
    ALTER TABLE "orders" ADD CONSTRAINT "orders_receipt_kind_chk" CHECK ("receipt_kind" IN ('fiscal', 'training', 'non_fiscal'));
  END IF;
END $$;
--> statement-breakpoint
INSERT INTO "permissions" ("key", "module", "description")
VALUES ('fiscal.training.manage', 'fiscalization', 'Switch the fiscal training mode (owner only)')
ON CONFLICT ("key") DO NOTHING;
