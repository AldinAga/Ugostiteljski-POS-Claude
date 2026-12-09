-- Make (platform, external_venue_id) unique across ALL tenants in delivery_platform_configs.
--
-- Background: an incoming Wolt/Glovo webhook is routed to a location by looking up the config
-- with (platform, external_venue_id, enabled) and taking the first row. Only (location_id,
-- platform) was unique, so a second tenant could save someone else's venue id and make that
-- lookup pick the wrong row (or fail the victim's signature check), breaking the victim's webhook.
--
-- Shape: a partial unique index; rows without a venue id (not configured yet) are unconstrained.
--
-- Existing data may already contain duplicates. We never delete or rewrite tenant data here: if
-- any duplicate pair exists the index is NOT created, a NOTICE says so, and an operator has to
-- resolve the rows and re-run the CREATE UNIQUE INDEX by hand. The application-level check in
-- the settings service is not a substitute, so this stays loud rather than silent.

DO $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM "delivery_platform_configs"
    WHERE "external_venue_id" IS NOT NULL
    GROUP BY "platform", "external_venue_id"
    HAVING count(*) > 1
  ) THEN
    RAISE NOTICE 'delivery_platform_configs has duplicate (platform, external_venue_id) rows; skipping unique index delivery_platform_configs_platform_venue_idx. Resolve the duplicates, then create it manually.';
  ELSE
    CREATE UNIQUE INDEX IF NOT EXISTS "delivery_platform_configs_platform_venue_idx"
      ON "delivery_platform_configs" ("platform", "external_venue_id")
      WHERE "external_venue_id" IS NOT NULL;
  END IF;
END $$;
