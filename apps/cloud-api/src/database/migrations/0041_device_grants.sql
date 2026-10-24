-- Pairing becomes a grant: a code can now be issued BY a gateway (authority_device_id), for a
-- named kitchen station, and the device it creates can be a credential-less child of that gateway
-- (parent_device_id), because the gateway vouches for its terminals on the LAN.
--
-- kitchen_station_id is a NEW column on both tables rather than a reuse of station_id: on devices,
-- station_id already means the physical terminal identifier typed into RedeemPairingCodeDto.
--
-- credential_hash becomes nullable so a terminal row can exist without a secret of its own. The
-- CHECK is what keeps that safe: a row with neither a credential nor a parent could never
-- authenticate yet would still look registered, so the database refuses it. Every code path that
-- reads credential_hash must treat NULL as "no credential" (DeviceService answers the uniform 401).
--
-- gateway_announcements lets a gateway on a restaurant's LAN be found by a browser on the same
-- public IP; gateway_seen_at is only compared with itself (the gateway's clock), never with cloud
-- time. legacy_terminal_count lives on the gateway row and is filled when it reports old terminals.
ALTER TABLE "device_pairing_codes" ADD COLUMN IF NOT EXISTS "authority_device_id" uuid REFERENCES "devices"("id");
--> statement-breakpoint
ALTER TABLE "device_pairing_codes" ADD COLUMN IF NOT EXISTS "kitchen_station_id" uuid REFERENCES "kitchen_stations"("id") ON DELETE SET NULL;
--> statement-breakpoint
ALTER TABLE "device_pairing_codes" ADD COLUMN IF NOT EXISTS "display_name" varchar(150);
--> statement-breakpoint
ALTER TABLE "devices" ADD COLUMN IF NOT EXISTS "parent_device_id" uuid REFERENCES "devices"("id");
--> statement-breakpoint
ALTER TABLE "devices" ADD COLUMN IF NOT EXISTS "locator_hash" varchar(128);
--> statement-breakpoint
ALTER TABLE "devices" ADD COLUMN IF NOT EXISTS "lan_urls" jsonb;
--> statement-breakpoint
ALTER TABLE "devices" ADD COLUMN IF NOT EXISTS "paired_offline" boolean NOT NULL DEFAULT false;
--> statement-breakpoint
ALTER TABLE "devices" ADD COLUMN IF NOT EXISTS "kitchen_station_id" uuid REFERENCES "kitchen_stations"("id") ON DELETE SET NULL;
--> statement-breakpoint
ALTER TABLE "devices" ADD COLUMN IF NOT EXISTS "gateway_seen_at" timestamp with time zone;
--> statement-breakpoint
ALTER TABLE "devices" ADD COLUMN IF NOT EXISTS "legacy_terminal_count" integer NOT NULL DEFAULT 0;
--> statement-breakpoint
ALTER TABLE "devices" ALTER COLUMN "credential_hash" DROP NOT NULL;
--> statement-breakpoint
DO $$ BEGIN
	ALTER TABLE "devices" ADD CONSTRAINT "devices_credential_or_parent_chk"
		CHECK ("credential_hash" IS NOT NULL OR "parent_device_id" IS NOT NULL);
EXCEPTION
	WHEN duplicate_object THEN NULL;
END $$;
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "gateway_announcements" (
	"announce_id" varchar(64) PRIMARY KEY NOT NULL,
	"public_ip" varchar(64) NOT NULL,
	"lan_urls" jsonb NOT NULL,
	"hostname" varchar(100) NOT NULL,
	"last_seen_at" timestamp with time zone NOT NULL
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "gateway_announcements_ip_seen_idx" ON "gateway_announcements" ("public_ip", "last_seen_at");
