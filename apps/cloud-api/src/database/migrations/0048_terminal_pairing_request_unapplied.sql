-- terminal_pairing_requests gains unapplied_at / unapplied_reason: an approval the gateway could
-- not apply.
--
-- An owner's approval mints a cloud terminal and parks its plaintext locator on the request row
-- until the gateway acknowledges. When the gateway cannot store that terminal (its own copy of the
-- request had already expired, a till approved it under another terminal id, the claim was
-- missing or did not match, the local insert failed) or a restart lost the credential before the
-- device collected it, the row used to stay approved with acknowledged_at NULL and the locator in
-- plaintext, and the cloud terminal stayed active, held by nobody, forever: once nothing was
-- pending the gateway stopped polling and never looked at it again.
--
-- The gateway now answers "could not apply". In one transaction the cloud claims the row with a
-- conditional UPDATE (this gateway's own request, this tenant, status = 'approved', unapplied_at
-- IS NULL; for a decision not yet acknowledged also acknowledged_at IS NULL, so an acknowledge and
-- a could-not-apply report racing each other have exactly one winner), stamps these columns,
-- clears the locator and revokes the terminal. The row then says what really happened: status
-- 'approved' (the owner did approve) with unapplied_at set (the approval was never applied).
--
-- Columns rather than a new status on purpose: a status means replacing the CHECK again, and
-- re-applying 0047 (which re-adds its five-value CHECK) would then fail on any row holding the new
-- value. ADD COLUMN IF NOT EXISTS is idempotent, and the inline CHECK is skipped with it.
ALTER TABLE "terminal_pairing_requests"
  ADD COLUMN IF NOT EXISTS "unapplied_at" timestamp with time zone;
--> statement-breakpoint
ALTER TABLE "terminal_pairing_requests"
  ADD COLUMN IF NOT EXISTS "unapplied_reason" text
  CHECK ("unapplied_reason" IN ('not_applied', 'lost'));
