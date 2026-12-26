-- When an employee's PIN, role or active flag last changed. JwtAuthGuard compares it with the
-- issue time of an access token and refuses a token issued before it, so a token stolen before a
-- PIN reset or a role change stops working at once instead of living out its 15 minutes. NULL means
-- "never changed", and every existing row stays NULL, so no current session is affected. Additive
-- and nullable, no backfill, re-runnable.

ALTER TABLE "employees" ADD COLUMN IF NOT EXISTS "credentials_changed_at" timestamp with time zone;
