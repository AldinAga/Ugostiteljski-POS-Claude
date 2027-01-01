-- Server cutoff for offline orders when a known licence becomes blocked. Store the earlier of
-- the first check that found the block and the previous grace deadline. NULL means there is no
-- recorded transition from an entitled licence, for example because the block predates this column.

ALTER TABLE "tenant_licence_state" ADD COLUMN IF NOT EXISTS "blocked_since" timestamp with time zone;
