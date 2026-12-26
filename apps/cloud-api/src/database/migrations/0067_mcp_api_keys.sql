-- Automation keys for the MCP server (docs/superpowers/specs/mcp-api-keys-design.md). A restaurant
-- owner makes a key that acts as that owner, inside that one tenant, with at most the owner's own
-- permissions. Only the SHA-256 of the key is stored, so a database leak cannot be replayed; the
-- tenant comes from this row and never from the request. Additive, nothing reads it until the
-- JwtAuthGuard meets a bearer token that starts with mk_. Re-runnable.

CREATE TABLE IF NOT EXISTS "mcp_api_keys" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
  "tenant_id" uuid NOT NULL REFERENCES "tenants"("id") ON DELETE CASCADE,
  "employee_id" uuid NOT NULL REFERENCES "employees"("id") ON DELETE CASCADE,
  "name" varchar(100) NOT NULL,
  "key_prefix" varchar(8) NOT NULL,
  "key_hash" varchar(64) NOT NULL,
  "scope" varchar(10) NOT NULL,
  "expires_at" timestamp with time zone NOT NULL,
  "revoked_at" timestamp with time zone,
  "last_used_at" timestamp with time zone,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL,
  CONSTRAINT "mcp_api_keys_scope_chk" CHECK ("scope" IN ('read', 'write'))
);
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "mcp_api_keys_hash_idx" ON "mcp_api_keys" ("key_hash");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "mcp_api_keys_tenant_idx" ON "mcp_api_keys" ("tenant_id", "created_at");
