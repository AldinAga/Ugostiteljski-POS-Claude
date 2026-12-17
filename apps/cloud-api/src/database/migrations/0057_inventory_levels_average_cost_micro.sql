-- Average cost with sub-minor precision, so the cost of cheap ingredients stops rounding to zero.
--
-- Background: `inventory_levels.average_cost_minor` is an integer per base unit. A gram of coffee
-- costs well under one minor unit, so the stored average rounds to 0 and `0 x 1000 g = 0`: the
-- margin of every cheap ingredient came out too high without any error (docs/superpowers/specs/
-- cogs-average-cost-design.md, 3.5, owner decision 7).
--
-- Shape: `average_cost_micro` is the average in 1e-6 minor units and becomes the source of truth.
-- `average_cost_minor` stays as the rounded derived value that reports and the UI already read.
-- This migration only adds the column and seeds it from the existing rounded value (exact for
-- every row that exists today, since the old value was a whole number of minor units); the code
-- that keeps the two in step on receipts lands in the next change.
--
-- Re-apply: the ADD is guarded, and the UPDATE only touches rows that still have the default, so
-- it never overwrites a micro value that later receipts have already written. It is a single
-- statement over one narrow column of a small per-warehouse table, so it needs no batching.
--
-- Numbering: 0056 belongs to the storno threshold work (PR 92), which lands first; this and the next
-- migration follow it, so the journal stays dense.

ALTER TABLE "inventory_levels" ADD COLUMN IF NOT EXISTS "average_cost_micro" bigint NOT NULL DEFAULT 0;
--> statement-breakpoint
UPDATE "inventory_levels"
   SET "average_cost_micro" = "average_cost_minor"::bigint * 1000000
 WHERE "average_cost_micro" = 0
   AND "average_cost_minor" <> 0;
