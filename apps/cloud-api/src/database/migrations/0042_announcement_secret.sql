-- An announcement used to be only "a gateway at this public IP said it is at this LAN address".
-- Anyone behind the same public IP could announce a fake address and have the wizard hand a
-- victim's pairing code to it. The announcing gateway now gets a secret (stored as SHA-256 only,
-- returned once); the wizard records WHICH announcement the operator picked on the grant
-- (located_announce_id), and a gateway link code that was located this way can only be redeemed by
-- the gateway that presents that announcement's id and secret.
--
-- first_seen_at is set once and never refreshed, so candidates can be listed oldest-live-first: an
-- attacker flooding fresh announcements cannot push the real, earlier one off the list.
-- Existing rows get NULL secret_hash and are no longer offered as candidates. Announcing again under
-- such an id is refused (409), so a gateway that announced before 0042 must pick a NEW announceId.
ALTER TABLE "gateway_announcements" ADD COLUMN IF NOT EXISTS "secret_hash" varchar(64);
--> statement-breakpoint
ALTER TABLE "gateway_announcements" ADD COLUMN IF NOT EXISTS "first_seen_at" timestamp with time zone NOT NULL DEFAULT now();
--> statement-breakpoint
ALTER TABLE "device_pairing_codes" ADD COLUMN IF NOT EXISTS "located_announce_id" varchar(64);
--> statement-breakpoint
-- located_at: locate offered announced gateways for this code. Once set, redeem requires a recorded
-- pick, so a code that was shown to a browser cannot be redeemed by a gateway nobody picked.
ALTER TABLE "device_pairing_codes" ADD COLUMN IF NOT EXISTS "located_at" timestamp with time zone;
