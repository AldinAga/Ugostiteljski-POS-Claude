-- Guest requests (feature #4): a guest at a table taps "Pozovi konobara" or
-- "Zatraži račun" in the QR menu and every POS till of the location is told.
-- The partial unique index is the idempotency guarantee: at most ONE open
-- request per table and type, so a guest mashing the button (or two phones at
-- the same table) cannot flood the tills. The last CHECK keeps a row from ever
-- claiming to be both open and acknowledged.

CREATE TABLE IF NOT EXISTS "guest_requests" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
  "tenant_id" uuid NOT NULL REFERENCES "tenants"("id") ON DELETE cascade,
  "location_id" uuid NOT NULL REFERENCES "locations"("id") ON DELETE cascade,
  "table_id" uuid NOT NULL REFERENCES "tables"("id") ON DELETE cascade,
  "type" text NOT NULL,
  "status" text DEFAULT 'open' NOT NULL,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL,
  "acknowledged_at" timestamp with time zone,
  "acknowledged_by" uuid REFERENCES "employees"("id") ON DELETE set null,
  CONSTRAINT "guest_requests_type_check" CHECK ("type" IN ('call_waiter', 'request_bill')),
  CONSTRAINT "guest_requests_status_check" CHECK ("status" IN ('open', 'acknowledged')),
  CONSTRAINT "guest_requests_ack_consistent_check" CHECK (("status" = 'open') = ("acknowledged_at" IS NULL))
);
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "guest_requests_open_unique_idx"
  ON "guest_requests" ("tenant_id", "table_id", "type") WHERE "status" = 'open';
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "guest_requests_location_status_idx"
  ON "guest_requests" ("tenant_id", "location_id", "status", "created_at");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "guest_requests_table_created_idx"
  ON "guest_requests" ("tenant_id", "table_id", "created_at");
