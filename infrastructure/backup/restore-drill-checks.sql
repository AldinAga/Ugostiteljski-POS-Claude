-- infrastructure/backup/restore-drill-checks.sql
--
-- Runbook §4.3 sanity checks, run against a freshly restored scratch
-- database by .github/workflows/restore-drill.yml. A separate file rather
-- than an inline heredoc in the workflow YAML: a bash heredoc's closing
-- delimiter must sit at column 0, which is incompatible with a YAML block
-- scalar's indentation requirement (every line of a `run: |` block must stay
-- indented) — this sidesteps that clash entirely and is more reviewable.
DO $$
DECLARE
  tenants_count int;
  migrations_count int;
BEGIN
  SELECT count(*) INTO tenants_count FROM tenants;
  IF tenants_count = 0 THEN
    RAISE EXCEPTION 'restore drill FAILED: tenants table is empty after restore';
  END IF;

  SELECT count(*) INTO migrations_count FROM drizzle.__drizzle_migrations;
  IF migrations_count = 0 THEN
    RAISE EXCEPTION 'restore drill FAILED: drizzle migrations table is empty after restore — restored DB is not actually usable by cloud-api';
  END IF;

  RAISE NOTICE 'restore drill sanity checks passed: % tenants, % migrations', tenants_count, migrations_count;
END $$;

-- Referential-integrity spot check — surfaced in logs, not a hard fail on
-- its own (an order legitimately can have zero items in a freshly
-- seeded/near-empty environment), but visible for a human to sanity-eyeball
-- per the runbook.
SELECT o.id, o.status, count(oi.id) AS item_count, count(p.id) AS payment_count
FROM orders o
LEFT JOIN order_items oi ON oi.order_id = o.id
LEFT JOIN payments p ON p.order_id = o.id
GROUP BY o.id, o.status
ORDER BY o.created_at DESC
LIMIT 5;
