-- A QR guest order can be taken over ("adopted") by a till through its Site Gateway, which
-- then mirrors the bill locally and serves it offline. From that moment the gateway's copy is
-- the one the till charges against, so the cloud must stop accepting the guest's own writes on
-- it -- otherwise items the guest adds later would exist only here and never be charged.
-- adopted_by_device_id records which gateway took it (the device that called
-- POST /sync/orders/:id/adopt); adopted_at when. Both NULL for every existing order: none was
-- ever adopted.
ALTER TABLE "orders" ADD COLUMN IF NOT EXISTS "adopted_by_device_id" uuid;
--> statement-breakpoint
ALTER TABLE "orders" ADD COLUMN IF NOT EXISTS "adopted_at" timestamp with time zone;
