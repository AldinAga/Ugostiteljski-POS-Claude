-- Two lookups on devices that run on every start-page visit and every gateway heartbeat had no
-- index and scanned the table:
--   * locator_hash: POST /onboarding/devices/where finds a terminal by the SHA-256 of the locator
--     token each time a till or kitchen screen opens the start page /uredjaj;
--   * parent_device_id: the gateway-terminal guard on every proxied call, the heartbeat's terminal
--     report, its revokedTerminalIds and the revoke cascade all select a gateway's children.
-- Plain b-tree indexes; IF NOT EXISTS so the file can be applied again without harm.
CREATE INDEX IF NOT EXISTS "devices_locator_hash_idx" ON "devices" USING btree ("locator_hash");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "devices_parent_device_idx" ON "devices" USING btree ("parent_device_id");
