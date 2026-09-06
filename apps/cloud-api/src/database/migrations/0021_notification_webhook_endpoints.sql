-- notification_webhook_endpoints — where a tenant's outbound integration
-- endpoint lives, so the webhook notification channel has somewhere to send.
--
-- Why this is a table of its own rather than a column on employees, the way
-- the email channel resolves employees.email:
--
-- Push and email address a PERSON. The dispatch pipeline resolves a
-- destination per employee and writes one notification_deliveries row per
-- (employee, channel). A webhook addresses a SYSTEM — the restaurant's own
-- software. Reusing the per-employee shape would POST the same event once per
-- matched employee, so a rule matching eight staff would deliver one order
-- event eight times. For an integration endpoint that is duplicate delivery,
-- not fan-out.
--
-- So webhook deliveries are per-tenant and fire once per event, with
-- notification_deliveries.employee_id left NULL — that column is already
-- nullable, so this needs no change there.
--
-- Note what this means for preferences: notification_preferences is keyed by
-- (employee, channel) and cannot express a tenant-level channel at all. The
-- webhook channel's on/off switch is the `enabled` column below, not a
-- preference row. Anything reading preferences must skip webhook rather than
-- look up a row that can never exist.

CREATE TABLE IF NOT EXISTS "notification_webhook_endpoints" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
  "tenant_id" uuid NOT NULL,
  -- The destination. Held as text rather than a constrained type: a webhook
  -- URL routinely carries a path token, and length limits here would reject
  -- legitimate endpoints.
  "url" text NOT NULL,
  -- Shared secret for the outbound signature. Signing mirrors the INBOUND
  -- scheme this codebase already uses (subscription-webhook-signature.service.ts)
  -- so there is one webhook convention rather than two:
  --   X-Webhook-Signature: hex(HMAC-SHA256(secret, "<timestamp>.<body>"))
  --   X-Webhook-Timestamp: unix seconds
  -- Never logged, and never returned by any API response.
  "secret" text NOT NULL,
  -- The channel's switch, since no preference row can represent it (above).
  "enabled" boolean DEFAULT true NOT NULL,
  -- Free-text label so an operator can tell two endpoints apart.
  "description" varchar(255),
  "created_at" timestamp with time zone DEFAULT now() NOT NULL,
  "updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
DO $$ BEGIN
  ALTER TABLE "notification_webhook_endpoints"
    ADD CONSTRAINT "notification_webhook_endpoints_tenant_id_tenants_id_fk"
    FOREIGN KEY ("tenant_id") REFERENCES "tenants"("id")
    ON DELETE cascade ON UPDATE no action;
EXCEPTION
  WHEN duplicate_object THEN null;
END $$;
--> statement-breakpoint
-- Every read of this table is "the enabled endpoint(s) for this tenant" —
-- dispatch resolves it once per event on the hot path. Tenant-first, because
-- tenant_id is the equality predicate and enabled only narrows it.
CREATE INDEX IF NOT EXISTS "notification_webhook_endpoints_tenant_idx"
  ON "notification_webhook_endpoints" USING btree ("tenant_id", "enabled");
