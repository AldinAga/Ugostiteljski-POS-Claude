-- PIN-only login: a paired till asks "which employee has this PIN?", with no employee code typed.
-- pin_hash is an argon2 hash with a random salt, so it cannot be searched or made unique. This
-- adds pin_lookup, a keyed deterministic digest (HMAC-SHA256 of "<tenant id>:<pin>" under the
-- server-side PIN_LOOKUP_KEY, 64 hex characters), and a unique index on (tenant_id, pin_lookup)
-- so two employees of one restaurant can never hold the same PIN. Different restaurants may.
--
-- pin_hash stays the credential that is verified; pin_lookup only finds the candidate row.
--
-- Existing PINs cannot be back-filled: the plain PIN is not recoverable from pin_hash, so rows
-- written before this migration have pin_lookup NULL and those employees must have a manager
-- set their PIN again. NULLs do not collide in a unique index, so this applies cleanly.
ALTER TABLE "employees" ADD COLUMN IF NOT EXISTS "pin_lookup" varchar(64);
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "employees_pin_lookup_tenant_idx" ON "employees" ("tenant_id", "pin_lookup");
