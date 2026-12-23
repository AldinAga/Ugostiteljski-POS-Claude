-- KdsService.listItems joins order_items to orders, filters by location and tenant (and optionally
-- by status and kitchen station) and sorts by sent_at, created_at with limit 200. No index covered
-- those columns, so Postgres read every item of the table and sorted them: measured on a scratch
-- PostgreSQL 16.15 with 50,000 orders (235,000 items), EXPLAIN ANALYZE went 7730 ms -> 0.70 ms
-- (no filter), 8482 ms -> 0.56 ms (status = 'sent') and 6240 ms -> 0.73 ms (station + status), see
-- docs/perf/sync-kds-index-proposals.md. The sync inbox, the board and the expo already use their
-- indexes and get nothing here.
--
-- Plain CREATE INDEX, not CONCURRENTLY: the migrator runs every migration inside one transaction,
-- where CONCURRENTLY is refused. The build takes a SHARE lock, so writes to order_items wait for it
-- (reads do not). A restaurant tenant's items are in the thousands to low millions, which is
-- seconds at worst, and migrations run while the API starts, before it takes traffic.
-- Cost: every write that changes status, sent_at or kitchen_station also updates these indexes (not
-- measured). Re-runnable.

CREATE INDEX IF NOT EXISTS "order_items_sent_idx" ON "order_items" ("sent_at", "created_at");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "order_items_status_sent_idx" ON "order_items" ("status", "sent_at", "created_at");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "order_items_station_status_sent_idx" ON "order_items" ("kitchen_station", "status", "sent_at", "created_at");
