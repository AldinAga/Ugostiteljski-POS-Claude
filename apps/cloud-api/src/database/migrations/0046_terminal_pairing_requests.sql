-- A new till or kitchen screen no longer types a code: it asks its site gateway, the gateway
-- relays the request here over its own authenticated link, and the owner approves or rejects it
-- in admin-web. This table is the cloud's copy of those requests and of the decision.
--
--   * (gateway_device_id, local_request_id) is unique: the gateway re-sends a request until the
--     cloud has it, and a re-send must land on the same row, never a second one.
--   * status moves pending -> approved | rejected only through a conditional UPDATE (status =
--     'pending' AND expires_at > now()), so approve twice, or approve racing reject, has one
--     winner. 'expired' is allowed for a later sweep; the read paths already treat a pending row
--     past expires_at as expired.
--   * pending_locator_token holds the plaintext locator of an approved terminal only until the
--     gateway acknowledges the decision; it is then set to NULL. The devices row keeps only its
--     SHA-256 (locator_hash), exactly as a code claim stores it.
--   * (tenant_id, location_id, status) serves the admin list, which the wizard polls.
-- IF NOT EXISTS throughout so the file can be applied again without harm.
CREATE TABLE IF NOT EXISTS "terminal_pairing_requests" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"tenant_id" uuid NOT NULL REFERENCES "tenants"("id") ON DELETE cascade,
	"location_id" uuid NOT NULL REFERENCES "locations"("id") ON DELETE cascade,
	"gateway_device_id" uuid NOT NULL REFERENCES "devices"("id") ON DELETE cascade,
	"local_request_id" text NOT NULL,
	"device_type" text NOT NULL,
	"suggested_name" text NOT NULL,
	"verification_code" text NOT NULL,
	"status" text DEFAULT 'pending' NOT NULL,
	"kitchen_station_id" uuid REFERENCES "kitchen_stations"("id") ON DELETE set null,
	"terminal_device_id" uuid REFERENCES "devices"("id") ON DELETE set null,
	"decided_by_employee_id" uuid REFERENCES "employees"("id") ON DELETE set null,
	"pending_locator_token" text,
	"decided_at" timestamp with time zone,
	"acknowledged_at" timestamp with time zone,
	"expires_at" timestamp with time zone NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "terminal_pairing_requests_status_check"
		CHECK ("status" IN ('pending', 'approved', 'rejected', 'expired')),
	CONSTRAINT "terminal_pairing_requests_device_type_check"
		CHECK ("device_type" IN ('pos', 'kds')),
	CONSTRAINT "terminal_pairing_requests_code_check"
		CHECK ("verification_code" ~ '^[0-9]{6}$')
);
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "terminal_pairing_requests_gateway_local_idx"
	ON "terminal_pairing_requests" USING btree ("gateway_device_id", "local_request_id");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "terminal_pairing_requests_tenant_location_status_idx"
	ON "terminal_pairing_requests" USING btree ("tenant_id", "location_id", "status");
