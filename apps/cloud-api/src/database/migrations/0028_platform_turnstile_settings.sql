-- Cloudflare Turnstile credentials for the staff login forms (admin-web + central-admin-web).
-- Single row, id='default'. secret_key_encrypted follows this repo's "*_encrypted, never the
-- raw value" convention -- see modules/platform/turnstile-secret-encryption.service.ts.

CREATE TABLE IF NOT EXISTS "platform_turnstile_settings" (
  "id" varchar(20) PRIMARY KEY DEFAULT 'default',
  "site_key" varchar(200),
  "secret_key_encrypted" text,
  "updated_at" timestamp with time zone NOT NULL DEFAULT now()
);
