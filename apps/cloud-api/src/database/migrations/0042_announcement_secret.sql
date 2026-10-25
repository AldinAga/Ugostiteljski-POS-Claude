-- An announcement used to be only "a gateway at this public IP said it is at this LAN address".
-- Anyone behind the same public IP could announce a fake address and have the wizard hand a
-- victim's pairing code to it. The announcing gateway now gets a secret (stored as SHA-256 only,
-- returned once); the wizard records WHICH announcement the operator picked on the grant
-- (located_announce_id), and a gateway link code that was located this way can only be redeemed by
-- the gateway that presents that announcement's id and secret.
--
-- first_seen_at is set once and never refreshed, so candidates can be listed oldest-live-first: an
-- attacker flooding fresh announcements cannot push the real, earlier one off the list.
-- Existing rows get NULL secret_hash and are no longer offered as candidates.
ALTER TABLE "gateway_announcements" ADD COLUMN IF NOT EXISTS "secret_hash" varchar(64);
--> statement-breakpoint
ALTER TABLE "gateway_announcements" ADD COLUMN IF NOT EXISTS "first_seen_at" timestamp with time zone NOT NULL DEFAULT now();
--> statement-breakpoint
ALTER TABLE "device_pairing_codes" ADD COLUMN IF NOT EXISTS "located_announce_id" varchar(64);
