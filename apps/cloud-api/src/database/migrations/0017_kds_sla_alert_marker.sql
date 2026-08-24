-- Add production_ticket_items.sla_alert_level / .sla_alerted_at — the
-- per-item marker that turns the `kds.ticket_critical` producer from a
-- fire-on-every-read into a fire-once-per-crossing.
--
-- Background: KdsService.getBoard() is the only path that recomputes SLA state
-- against wall-clock time, so it is the only place a STUCK ticket (queued,
-- never bumped) can be discovered. But getBoard is also a poll target — KDS
-- screens hit it every couple of seconds, and the WS gateway calls it again on
-- every board broadcast. Without a persisted marker, nothing in the system can
-- tell "this item just crossed into critical" from "this is the 500th poll of
-- an item that has been critical for ten minutes", so every poll ran the full
-- notification fan-out (rule lookup + notification_events UPDATE, and once the
-- cooldown lapsed, a delivery row + push enqueue per active employee per
-- channel). It also meant notification_events.occurrence_count — surfaced to
-- users as the "Nx ponovljeno" badge — counted board polls rather than real
-- occurrences.
--
-- Shape: NULL = no SLA alert outstanding for this item. Non-NULL = the alert
-- for that level has already been raised for the current episode. getBoard
-- claims a crossing with a single conditional UPDATE
--   UPDATE production_ticket_items SET sla_alert_level = 'critical', ...
--    WHERE id IN (...) AND sla_alert_level IS NULL RETURNING *
-- so concurrent pollers (and replicas) race on the row, not on the notification
-- pipeline: exactly one caller gets the row back and dispatches. The marker is
-- cleared back to NULL when the item leaves the critical state (bump to
-- 'ready', which also raises the paired `recovered: true` event, and recall,
-- which puts the item back on the active board), so a genuinely new crossing
-- can fire again.
--
-- Deliberately nullable with no default: existing rows must start at NULL
-- ("nothing outstanding"), which is exactly what ADD COLUMN gives us. That
-- means at most one catch-up alert per currently-critical item on first deploy,
-- which is the correct behaviour — those alerts are real.

ALTER TABLE "production_ticket_items" ADD COLUMN IF NOT EXISTS "sla_alert_level" varchar(20);
--> statement-breakpoint
ALTER TABLE "production_ticket_items" ADD COLUMN IF NOT EXISTS "sla_alerted_at" timestamp with time zone;
--> statement-breakpoint
-- The claim UPDATE always filters `sla_alert_level IS NULL` on top of an id
-- list, and the sweep-style question "which items still have an outstanding
-- SLA alert?" filters the complement. Partial index on the non-NULL side keeps
-- it tiny: unalerted items (the overwhelming majority) are not indexed at all.
CREATE INDEX IF NOT EXISTS "production_ticket_items_sla_alert_idx"
  ON "production_ticket_items" USING btree ("sla_alert_level")
  WHERE "sla_alert_level" IS NOT NULL;
