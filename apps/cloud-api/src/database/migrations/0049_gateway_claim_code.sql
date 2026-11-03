-- Add the claim-code columns to gateway_announcements so an unlinked Site Gateway can
-- show a short code on its own page and the owner can link it by typing that code in admin.
--
-- Background: until now a gateway was found only through a pairing code the admin generated
-- first and typed on the gateway page (locate/select). That works for the person standing at
-- the gateway, but a gateway installed by someone else has no way to say "I am here, link me".
-- The announcement already identifies the gateway and already carries a per-announcement secret,
-- so the code rides on it instead of creating a second identity.
--
-- Shape: claim_code_hash is SHA-256 hex of the 8-character code (the plain code is returned to
-- the announcing gateway once and never stored). claim_expires_at is mint time + 15 minutes.
-- A later claim binds the announcement with one conditional UPDATE and fills claimed_tenant_id,
-- claimed_location_id, claimed_by and claimed_at; claimed_at IS NOT NULL is what stops announce
-- from minting another code for a gateway that is already spoken for.
--
-- Deliberately nullable with no default: existing rows start as "no code, not claimed", which
-- is exactly what ADD COLUMN gives us. No FKs on the claimed_* ids: the announcement row is
-- short-lived (pruned after an hour, deleted on redeem) and must never block a tenant delete.

ALTER TABLE "gateway_announcements" ADD COLUMN IF NOT EXISTS "claim_code_hash" varchar(64);
--> statement-breakpoint
ALTER TABLE "gateway_announcements" ADD COLUMN IF NOT EXISTS "claim_expires_at" timestamp with time zone;
--> statement-breakpoint
ALTER TABLE "gateway_announcements" ADD COLUMN IF NOT EXISTS "claimed_tenant_id" uuid;
--> statement-breakpoint
ALTER TABLE "gateway_announcements" ADD COLUMN IF NOT EXISTS "claimed_location_id" uuid;
--> statement-breakpoint
ALTER TABLE "gateway_announcements" ADD COLUMN IF NOT EXISTS "claimed_by" varchar(64);
--> statement-breakpoint
ALTER TABLE "gateway_announcements" ADD COLUMN IF NOT EXISTS "claimed_at" timestamp with time zone;
--> statement-breakpoint
-- The claim route looks an announcement up by the hash of the typed code, so the lookup needs an
-- index. Partial: most rows never ask for a code. Not unique: two announcements drawing the same
-- 32^8 code is astronomically unlikely, and the claim UPDATE checks its own returned row anyway.
CREATE INDEX IF NOT EXISTS "gateway_announcements_claim_code_idx"
  ON "gateway_announcements" USING btree ("claim_code_hash")
  WHERE "claim_code_hash" IS NOT NULL;
