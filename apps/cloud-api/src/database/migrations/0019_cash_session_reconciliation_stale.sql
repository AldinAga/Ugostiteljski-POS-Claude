-- Add cash_sessions.reconciliation_stale_at — the marker that keeps a cash
-- session's reconciled figures from diverging from reality in silence.
--
-- Background: closeCashSession writes closing_count_minor / expected_cash_minor
-- / variance_minor onto the session, and those are what an operator signs off
-- on. But createCashMovement only checked that the session EXISTS, not that it
-- was still open, so a movement could land on an already-closed session — most
-- realistically a late `sale` arriving from pos-web's offline sync after the
-- till was cashed up, but also a manual pay_in/pay_out/adjustment. When that
-- happened the stored variance quietly stopped adding up, with nothing anywhere
-- recording that it had.
--
-- Why the movement is still accepted: the alternative (reject with 409) fails a
-- genuine payment at the till because of the drawer's bookkeeping state, which
-- is the wrong trade for money that has actually changed hands. So the movement
-- is written, and this column records that the session's figures are now stale.
--
-- Shape: NULL = figures still trustworthy. Non-NULL = timestamp of the FIRST
-- post-close movement. Set with a conditional UPDATE
--   UPDATE cash_sessions SET reconciliation_stale_at = now()
--    WHERE id = ? AND reconciliation_stale_at IS NULL
-- so repeated late movements keep the original "went stale at" instant rather
-- than walking it forward.
--
-- Deliberately never cleared: reconcileCashSession only flips status
-- closed -> reconciled, it does not recompute the variance, so letting
-- reconciliation reset this flag would let a sign-off erase the very fact it
-- should be reacting to. This is an audit fact about what happened, not a
-- clearable to-do.
--
-- Nullable with no default, so every existing row starts as "not stale", which
-- is the correct reading: nothing is known to have landed post-close for them.

ALTER TABLE "cash_sessions" ADD COLUMN IF NOT EXISTS "reconciliation_stale_at" timestamp with time zone;
--> statement-breakpoint
-- The only interesting question is "which sessions went stale?", and stale
-- sessions are the rare exception. Partial index on the non-NULL side keeps
-- this tiny — healthy sessions are not indexed at all.
CREATE INDEX IF NOT EXISTS "cash_sessions_reconciliation_stale_idx"
  ON "cash_sessions" USING btree ("reconciliation_stale_at")
  WHERE "reconciliation_stale_at" IS NOT NULL;
