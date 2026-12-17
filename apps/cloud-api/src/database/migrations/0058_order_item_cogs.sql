-- Immutable cost-of-goods snapshot per sold order item, so a margin never moves after the sale.
--
-- Background: today's margin is recomputed from the current recipe and the current standard cost
-- on every call, so changing either rewrites history (docs/superpowers/specs/
-- cogs-average-cost-design.md, 1 and 3.1). The owner's decision is the weighted average cost at the
-- moment of sale, frozen.
--
-- Shape: `order_item_cogs` is the header, one row per order item and kind. `kind='sale'` is
-- written when the bill closes; `kind='reversal'` rows are negative copies that point at the
-- original through `reverses_id` and are never edited in place. `cogs_minor` is NULL when the cost
-- is unknown (no recipe, ingredient without a price): unknown is not zero, and the report counts
-- those rows instead of hiding them. `order_item_cogs_lines` holds one row per ingredient with the
-- unit cost in micro-minor units and a copy of the recipe quantity, so the snapshot does not
-- depend on `product_ingredients` or `default_cost_minor` afterwards. Names are copied so the
-- history survives deleting a product or an ingredient.
--
-- Claims: the partial unique index on (tenant_id, order_item_id) WHERE kind='sale' is what makes
-- a replayed close or a second caller write nothing; (tenant_id, reversal_key) does the same for a
-- repeated storno. order_item_id has no foreign key on purpose: the snapshot must outlive edits
-- to the item row and the claim index is its only link.
--
-- No backfill: sales before this table exist are shown separately as legacy by the reports.
-- Re-apply: every statement is guarded.

CREATE TABLE IF NOT EXISTS "order_item_cogs" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
  "tenant_id" uuid NOT NULL REFERENCES "tenants"("id") ON DELETE CASCADE,
  "location_id" uuid NOT NULL REFERENCES "locations"("id") ON DELETE RESTRICT,
  "order_id" uuid NOT NULL REFERENCES "orders"("id") ON DELETE CASCADE,
  "order_item_id" uuid NOT NULL,
  "kind" varchar(10) NOT NULL,
  -- NO ACTION, not RESTRICT: it is checked at the end of the statement, so a reset that deletes a
  -- tenant's originals and reversals in one DELETE does not trip over its own row order.
  "reverses_id" uuid REFERENCES "order_item_cogs"("id"),
  "reversal_key" varchar(100),
  "disposition" varchar(20),
  "product_id" uuid REFERENCES "products"("id") ON DELETE SET NULL,
  "product_name" varchar(255) NOT NULL,
  "quantity_sold" integer NOT NULL,
  "business_date" varchar(10) NOT NULL,
  "employee_id" uuid REFERENCES "employees"("id") ON DELETE SET NULL,
  "cash_session_id" uuid,
  "cost_status" varchar(30) NOT NULL,
  "cogs_minor" bigint,
  "occurred_at" timestamp with time zone NOT NULL,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL,
  CONSTRAINT "order_item_cogs_kind_chk" CHECK ("kind" IN ('sale', 'reversal')),
  CONSTRAINT "order_item_cogs_reversal_chk" CHECK (("kind" = 'reversal') = ("reverses_id" IS NOT NULL)),
  CONSTRAINT "order_item_cogs_disposition_chk" CHECK (
    "disposition" IS NULL OR ("kind" = 'reversal' AND "disposition" IN ('restocked', 'written_off'))
  ),
  CONSTRAINT "order_item_cogs_cost_status_chk" CHECK (
    "cost_status" IN ('pending', 'costed', 'estimated', 'no_recipe', 'ingredient_without_cost', 'no_warehouse')
  )
);
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "order_item_cogs_sale_claim_idx"
  ON "order_item_cogs" USING btree ("tenant_id", "order_item_id") WHERE "kind" = 'sale';
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "order_item_cogs_reversal_key_idx"
  ON "order_item_cogs" USING btree ("tenant_id", "reversal_key") WHERE "reversal_key" IS NOT NULL;
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "order_item_cogs_location_date_idx"
  ON "order_item_cogs" USING btree ("tenant_id", "location_id", "business_date");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "order_item_cogs_cash_session_idx"
  ON "order_item_cogs" USING btree ("tenant_id", "cash_session_id");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "order_item_cogs_product_date_idx"
  ON "order_item_cogs" USING btree ("tenant_id", "product_id", "business_date");
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "order_item_cogs_lines" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
  "tenant_id" uuid NOT NULL REFERENCES "tenants"("id") ON DELETE CASCADE,
  "cogs_id" uuid NOT NULL REFERENCES "order_item_cogs"("id") ON DELETE CASCADE,
  "inventory_product_id" uuid REFERENCES "inventory_products"("id") ON DELETE SET NULL,
  "inventory_product_name" varchar(255) NOT NULL,
  "warehouse_id" uuid,
  "movement_id" uuid REFERENCES "inventory_movements"("id") ON DELETE SET NULL,
  "quantity_consumed" numeric(20, 6) NOT NULL,
  "quantity_per_unit" numeric(20, 6) NOT NULL,
  "recipe_unit_id" uuid,
  "unit_factor_to_base" numeric(20, 6),
  "unit_cost_micro" bigint,
  "cost_basis" varchar(30) NOT NULL,
  "stock_after" numeric(20, 6),
  "cost_micro" bigint,
  CONSTRAINT "order_item_cogs_lines_cost_basis_chk" CHECK (
    "cost_basis" IN ('average', 'average_negative_stock', 'standard_fallback', 'none', 'unit_mismatch')
  )
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "order_item_cogs_lines_cogs_idx"
  ON "order_item_cogs_lines" USING btree ("cogs_id");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "order_item_cogs_lines_tenant_product_idx"
  ON "order_item_cogs_lines" USING btree ("tenant_id", "inventory_product_id");
