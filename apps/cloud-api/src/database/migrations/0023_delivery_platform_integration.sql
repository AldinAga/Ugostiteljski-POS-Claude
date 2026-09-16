-- Delivery platform integration (Wolt/Glovo) -- architecture scaffold. No live credentials
-- wired by this migration; see src/modules/delivery for the module this feeds.
--
-- Two things:
--   1. orders gets one new nullable column, external_platform, so a platform-originated order
--      can be told apart from a QR/staff one and de-duplicated on webhook replay (both
--      platforms explicitly document at-least-once delivery). The order's own external id
--      rides in the EXISTING orders.external_ref column (added earlier, never actually wired
--      to anything until now) rather than a second new column -- one already-unused free-text
--      slot is enough, and adding a parallel one would just be two places to keep in sync.
--   2. delivery_platform_configs holds the per-location mapping to each platform's own
--      venue/store id, plus a REFERENCE to where the real API key/webhook secret lives (an
--      env var NAME, never the secret itself) -- the same "*_ref, not the raw value" convention
--      apps/site-gateway's fiscal_profiles table already uses (see
--      apps/site-gateway/src/components/fiscal/types.ts FiscalProfileRow.api_key_ref) for the
--      identical reason: a business-data row must never be the thing that leaks a credential.

ALTER TABLE "orders" ADD COLUMN IF NOT EXISTS "external_platform" varchar(20);
--> statement-breakpoint
-- Partial: only orders that actually came from a platform need this uniqueness -- the WHERE
-- keeps the index small (platform orders are the minority) and makes the constraint's purpose
-- explicit: two orders with external_platform IS NULL are never compared against each other by
-- this index at all.
CREATE UNIQUE INDEX IF NOT EXISTS "orders_external_platform_ref_idx"
  ON "orders" USING btree ("tenant_id", "external_platform", "external_ref")
  WHERE "external_platform" IS NOT NULL;
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "delivery_platform_configs" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
  "tenant_id" uuid NOT NULL,
  "location_id" uuid NOT NULL,
  -- 'wolt' | 'glovo' -- not a pgEnum, matching orders.external_platform above and this
  -- project's own preference for varchar + application-level validation on genuinely
  -- append-only small vocabularies (new platforms are added by shipping a new provider, not
  -- by an ALTER TYPE migration).
  "platform" varchar(20) NOT NULL,
  -- Explicit opt-in, defaulted off: a row existing (created while wiring up the location
  -- mapping) must never itself start accepting live orders.
  "enabled" boolean DEFAULT false NOT NULL,
  -- This location's id in the PLATFORM's own system (Wolt venue id / Glovo Store ID) --
  -- required to route an inbound webhook (which identifies itself only by the platform's own
  -- id) back to one of our locations. Nullable: filled in once the tenant completes that
  -- platform's onboarding, not at row-creation time.
  "external_venue_id" varchar(100),
  "api_key_env_var" varchar(100),
  "webhook_secret_env_var" varchar(100),
  "created_at" timestamp with time zone DEFAULT now() NOT NULL,
  "updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
DO $$ BEGIN
  ALTER TABLE "delivery_platform_configs"
    ADD CONSTRAINT "delivery_platform_configs_tenant_id_tenants_id_fk"
    FOREIGN KEY ("tenant_id") REFERENCES "tenants"("id")
    ON DELETE cascade ON UPDATE no action;
EXCEPTION
  WHEN duplicate_object THEN null;
END $$;
--> statement-breakpoint
DO $$ BEGIN
  ALTER TABLE "delivery_platform_configs"
    ADD CONSTRAINT "delivery_platform_configs_location_id_locations_id_fk"
    FOREIGN KEY ("location_id") REFERENCES "locations"("id")
    ON DELETE cascade ON UPDATE no action;
EXCEPTION
  WHEN duplicate_object THEN null;
END $$;
--> statement-breakpoint
-- One row per (location, platform): a location can be wired to both Wolt and Glovo, but not
-- twice to the same platform.
CREATE UNIQUE INDEX IF NOT EXISTS "delivery_platform_configs_location_platform_idx"
  ON "delivery_platform_configs" USING btree ("location_id", "platform");
