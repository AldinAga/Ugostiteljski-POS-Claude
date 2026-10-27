-- One open cash shift per location. Opening a shift was a bare INSERT with no check at all, so
-- every press of "Otvori smenu" (owner app, and now the till's payment screen) created another
-- open row for the same location; two tills that both saw "no shift" each opened one, and the
-- later close then counted a drawer holding cash booked to a different session. The partial
-- unique index makes the INSERT itself the claim: the loser gets 23505, which PaymentService
-- answers as 409 CASH_SESSION_ALREADY_OPEN. Closed and reconciled shifts are untouched.
--
-- Existing data: if some location already holds two or more open shifts, the index cannot be
-- built. This migration then stops with the affected locations named instead of closing or
-- deleting any row itself — which of those shifts is the real one is a cash-count decision for
-- a person (close the extra ones through the normal close flow, then re-run the migration).
DO $$
DECLARE
  dupes text;
BEGIN
  SELECT string_agg(format('tenant %s / location %s (%s open)', tenant_id, location_id, n), '; ')
    INTO dupes
    FROM (
      SELECT tenant_id, location_id, count(*) AS n
        FROM cash_sessions
       WHERE status = 'open'
       GROUP BY tenant_id, location_id
      HAVING count(*) > 1
    ) d;
  IF dupes IS NOT NULL THEN
    RAISE EXCEPTION 'cash_sessions: more than one open shift per location, close the extras first: %', dupes;
  END IF;
END $$;
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "cash_sessions_one_open_per_location_idx"
  ON "cash_sessions" USING btree ("tenant_id", "location_id")
  WHERE "status" = 'open';
