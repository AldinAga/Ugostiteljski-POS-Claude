-- ADR-0021 (field-device update mechanism): which release channel each
-- device's Gateway/POS/KDS build pulls from, and a stand-in reference for
-- "what's the latest version per channel" until a real release-manifest
-- feed exists (see ADR-0021's Migration/Reversal notes on the update
-- pipeline). Default 'stable' so every existing device (backfilled by this
-- ADD COLUMN's DEFAULT) and every newly-registered one stays conservative
-- until a central admin deliberately opts it into 'pilot'/'internal'.

DO $$ BEGIN
  CREATE TYPE "device_update_channel" AS ENUM ('internal', 'pilot', 'stable');
EXCEPTION
  WHEN duplicate_object THEN NULL;
END $$;
--> statement-breakpoint

ALTER TABLE "devices" ADD COLUMN IF NOT EXISTS "update_channel" "device_update_channel" NOT NULL DEFAULT 'stable';
--> statement-breakpoint

CREATE TABLE IF NOT EXISTS "device_update_channel_versions" (
  "channel" "device_update_channel" PRIMARY KEY,
  "latest_version" varchar(50) NOT NULL,
  "updated_at" timestamp with time zone NOT NULL DEFAULT now()
);
