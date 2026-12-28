-- When a till sells offline at one price and the catalog price changed before the sale reached the
-- cloud, the cloud keeps the CATALOG price (owner decision 2026-12-27: "nova cena") and the guest has
-- paid the till's price. The gap is recorded here as an open item. Nothing writes it off by itself:
-- only a manager does, with who and when, and never an automation key. Additive, re-runnable.

CREATE TABLE IF NOT EXISTS "order_price_differences" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
  "tenant_id" uuid NOT NULL REFERENCES "tenants"("id") ON DELETE CASCADE,
  "order_id" uuid NOT NULL REFERENCES "orders"("id") ON DELETE CASCADE,
  "order_item_id" uuid NOT NULL REFERENCES "order_items"("id") ON DELETE CASCADE,
  "product_name" varchar(255) NOT NULL,
  "quantity" integer NOT NULL,
  "till_unit_price_minor" integer NOT NULL,
  "catalog_unit_price_minor" integer NOT NULL,
  "difference_minor" integer NOT NULL,
  "status" varchar(20) NOT NULL DEFAULT 'open',
  "resolved_by" uuid,
  "resolved_at" timestamp with time zone,
  "resolution_note" text,
  "created_at" timestamp with time zone NOT NULL DEFAULT now(),
  CONSTRAINT "order_price_differences_status_check" CHECK ("status" IN ('open', 'written_off'))
);
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "order_price_differences_item_idx" ON "order_price_differences" ("order_item_id");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "order_price_differences_tenant_status_idx" ON "order_price_differences" ("tenant_id", "status", "created_at");
