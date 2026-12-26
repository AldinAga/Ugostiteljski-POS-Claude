-- Call-waiter v2 (docs/superpowers/specs/call-waiter-design.md, section 5): a guest request that a
-- waiter took stayed "acknowledged" forever, so the guest saw "Konobar dolazi" for up to two hours
-- and nothing ever recorded that the table was actually served. This adds the terminal state
-- 'closed' (with when and why) and escalated_at, the one-shot marker the escalation job will use so
-- a request is escalated once and not on every tick.
--
-- Additive and dark: every new column is nullable, no code writes 'closed' until
-- CALL_WAITER_V2_ENABLED is turned on, and rows written before this migration still satisfy both
-- rewritten CHECKs (open <=> no acknowledgement; acknowledged => has one; closed => has closed_at).
-- The old two-way CHECK ("status = 'open'") = ("acknowledged_at" IS NULL) cannot stay: an expired
-- request is closed without ever having been acknowledged. Re-runnable.

ALTER TABLE "guest_requests" ADD COLUMN IF NOT EXISTS "closed_at" timestamp with time zone;
--> statement-breakpoint
ALTER TABLE "guest_requests" ADD COLUMN IF NOT EXISTS "closed_reason" text;
--> statement-breakpoint
ALTER TABLE "guest_requests" ADD COLUMN IF NOT EXISTS "escalated_at" timestamp with time zone;
--> statement-breakpoint
ALTER TABLE "guest_requests" DROP CONSTRAINT IF EXISTS "guest_requests_status_check";
--> statement-breakpoint
ALTER TABLE "guest_requests" ADD CONSTRAINT "guest_requests_status_check"
  CHECK ("status" IN ('open', 'acknowledged', 'closed'));
--> statement-breakpoint
ALTER TABLE "guest_requests" DROP CONSTRAINT IF EXISTS "guest_requests_ack_consistent_check";
--> statement-breakpoint
ALTER TABLE "guest_requests" ADD CONSTRAINT "guest_requests_ack_consistent_check"
  CHECK (
    ("status" = 'open' AND "acknowledged_at" IS NULL)
    OR ("status" = 'acknowledged' AND "acknowledged_at" IS NOT NULL)
    OR "status" = 'closed'
  );
--> statement-breakpoint
ALTER TABLE "guest_requests" DROP CONSTRAINT IF EXISTS "guest_requests_closed_consistent_check";
--> statement-breakpoint
ALTER TABLE "guest_requests" ADD CONSTRAINT "guest_requests_closed_consistent_check"
  CHECK (
    ("status" = 'closed') = ("closed_at" IS NOT NULL)
    AND ("closed_reason" IS NULL OR "closed_reason" IN ('done', 'bill_paid', 'expired'))
  );
