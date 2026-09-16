-- Wolt/Glovo credentials are entered by the restaurant owner through admin-web's own
-- Settings page (not a .env file), so there is no env var to reference -- store the
-- credential itself, encrypted at rest with DeliverySecretEncryptionService
-- (AES-256-GCM, see src/modules/delivery/delivery-secret-encryption.service.ts).
-- This table has not shipped to any real environment yet (added this same session), so
-- the old env-var-reference columns are dropped outright rather than migrated.

ALTER TABLE "delivery_platform_configs" DROP COLUMN IF EXISTS "api_key_env_var";
--> statement-breakpoint
ALTER TABLE "delivery_platform_configs" DROP COLUMN IF EXISTS "webhook_secret_env_var";
--> statement-breakpoint
ALTER TABLE "delivery_platform_configs" ADD COLUMN IF NOT EXISTS "api_key_encrypted" text;
--> statement-breakpoint
ALTER TABLE "delivery_platform_configs" ADD COLUMN IF NOT EXISTS "webhook_secret_encrypted" text;
