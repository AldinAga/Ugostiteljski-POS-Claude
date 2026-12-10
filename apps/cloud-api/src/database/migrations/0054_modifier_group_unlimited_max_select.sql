-- modifier_groups.max_select becomes nullable: NULL = no upper bound on how many options a
-- guest may pick from the group (e.g. "extra toppings, any number").
--
-- Background: the column was NOT NULL DEFAULT 1, so the only way to say "as many as you like"
-- was to invent a large number, and every client then rendered it literally ("do 99"). The owner
-- decided the group should be able to say "unlimited" for real. min_select is untouched and still
-- applies, so a group can still demand "at least 1" with no ceiling.
--
-- Existing rows keep the number they have: DROP NOT NULL rewrites nothing, and nobody's menu
-- silently becomes unlimited. The DEFAULT 1 is left in place so a group created without an
-- explicit value behaves exactly as before.
--
-- Rollout order matters. Every consumer that compares max_select as a number (order validation,
-- pos-web and guest-web option pickers) is changed in the same release to treat NULL as
-- "unbounded"; nothing writes NULL until the admin UI offers it, which ships after those clients.
--
-- DROP NOT NULL is already a no-op on a nullable column; the DO block only makes that guard
-- explicit, since the Postgres tier applies every hand-written migration a second time.

DO $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = current_schema()
      AND table_name = 'modifier_groups'
      AND column_name = 'max_select'
      AND is_nullable = 'NO'
  ) THEN
    ALTER TABLE "modifier_groups" ALTER COLUMN "max_select" DROP NOT NULL;
  END IF;
END $$;
