-- Add notification_deliveries.provider_tickets (jsonb) for the Expo push
-- RECEIPTS pass, which is what makes the `delivered` status of
-- notification_delivery_status reachable at all.
--
-- Background: an Expo push *ticket* with status 'ok' only means Expo ACCEPTED
-- the message, so cloud-worker reconciles a successful send to 'sent'. Actual
-- delivery is reported later by POST https://exp.host/--/api/v2/push/getReceipts,
-- keyed by ticket id (Expo keeps receipts for ~24h and recommends waiting
-- ~15 minutes before the first poll).
--
-- Why a new column instead of reusing provider_message_id:
--   * one delivery fans out to EVERY active push token of the recipient, so a
--     send produces N tickets, while provider_message_id is a single
--     varchar(255) that stores only the first accepted ticket;
--   * a receipt whose details.error is 'DeviceNotRegistered' must revoke the
--     ONE device token that ticket belonged to — provider_message_id carries
--     no ticket -> token association, so it cannot drive that decision.
-- provider_message_id keeps its current meaning and readers; this is additive.
--
-- Shape: [{ "ticketId": "<expo ticket uuid>", "token": "ExponentPushToken[...]" }]
-- NULL / absent means "no receipts pass applies to this row" (older rows, or a
-- provider that does not issue tickets).

ALTER TABLE "notification_deliveries" ADD COLUMN IF NOT EXISTS "provider_tickets" jsonb;
--> statement-breakpoint
-- The receipts worker polls for rows still awaiting a receipt. Partial index so
-- it stays tiny: only 'sent' rows that actually carry tickets qualify.
CREATE INDEX IF NOT EXISTS "notification_deliveries_pending_receipt_idx"
  ON "notification_deliveries" USING btree ("status")
  WHERE "provider_tickets" IS NOT NULL AND "status" = 'sent';
