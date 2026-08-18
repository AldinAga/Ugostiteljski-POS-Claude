DO $$ BEGIN
 CREATE TYPE "public"."central_admin_role" AS ENUM('super_admin', 'support');
EXCEPTION
 WHEN duplicate_object THEN null;
END $$;
--> statement-breakpoint
DO $$ BEGIN
 CREATE TYPE "public"."production_ticket_item_status" AS ENUM('queued', 'preparing', 'ready', 'completed', 'cancelled');
EXCEPTION
 WHEN duplicate_object THEN null;
END $$;
--> statement-breakpoint
DO $$ BEGIN
 CREATE TYPE "public"."production_ticket_status" AS ENUM('queued', 'preparing', 'partially_ready', 'ready', 'completed', 'cancelled');
EXCEPTION
 WHEN duplicate_object THEN null;
END $$;
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "central_admin_users" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"email" varchar(255) NOT NULL,
	"password_hash" varchar(255) NOT NULL,
	"display_name" varchar(200),
	"role" "central_admin_role" DEFAULT 'support' NOT NULL,
	"is_active" boolean DEFAULT true NOT NULL,
	"mfa_secret" text,
	"mfa_enabled" boolean DEFAULT false NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "central_admin_users_email_unique" UNIQUE("email")
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "production_ticket_items" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"production_ticket_id" uuid NOT NULL,
	"source_order_item_id" uuid NOT NULL,
	"catalog_item_id" uuid,
	"name_snapshot" varchar(255) NOT NULL,
	"variant_name_snapshot" varchar(150),
	"quantity_snapshot" integer DEFAULT 1 NOT NULL,
	"modifier_snapshot" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"note_snapshot" text,
	"seat_number_snapshot" integer,
	"course_snapshot" integer DEFAULT 1 NOT NULL,
	"display_order_snapshot" integer DEFAULT 0 NOT NULL,
	"status" "production_ticket_item_status" DEFAULT 'queued' NOT NULL,
	"queued_at" timestamp with time zone DEFAULT now() NOT NULL,
	"started_at" timestamp with time zone,
	"ready_at" timestamp with time zone,
	"completed_at" timestamp with time zone,
	"cancelled_at" timestamp with time zone,
	"version" integer DEFAULT 1 NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "production_tickets" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"tenant_id" uuid NOT NULL,
	"location_id" uuid NOT NULL,
	"station_id" uuid NOT NULL,
	"source_order_id" uuid NOT NULL,
	"source_order_number" integer NOT NULL,
	"source_round_id" uuid NOT NULL,
	"order_type_snapshot" "order_type" NOT NULL,
	"table_id" uuid,
	"table_display_name_snapshot" varchar(100),
	"operator_id" uuid,
	"priority" varchar(20) DEFAULT 'normal' NOT NULL,
	"status" "production_ticket_status" DEFAULT 'queued' NOT NULL,
	"sent_at" timestamp with time zone DEFAULT now() NOT NULL,
	"first_started_at" timestamp with time zone,
	"ready_at" timestamp with time zone,
	"completed_at" timestamp with time zone,
	"version" integer DEFAULT 1 NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
DO $$ BEGIN
 ALTER TABLE "production_ticket_items" ADD CONSTRAINT "production_ticket_items_production_ticket_id_production_tickets_id_fk" FOREIGN KEY ("production_ticket_id") REFERENCES "public"."production_tickets"("id") ON DELETE cascade ON UPDATE no action;
EXCEPTION
 WHEN duplicate_object THEN null;
END $$;
--> statement-breakpoint
DO $$ BEGIN
 ALTER TABLE "production_ticket_items" ADD CONSTRAINT "production_ticket_items_source_order_item_id_order_items_id_fk" FOREIGN KEY ("source_order_item_id") REFERENCES "public"."order_items"("id") ON DELETE cascade ON UPDATE no action;
EXCEPTION
 WHEN duplicate_object THEN null;
END $$;
--> statement-breakpoint
DO $$ BEGIN
 ALTER TABLE "production_tickets" ADD CONSTRAINT "production_tickets_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id") ON DELETE cascade ON UPDATE no action;
EXCEPTION
 WHEN duplicate_object THEN null;
END $$;
--> statement-breakpoint
DO $$ BEGIN
 ALTER TABLE "production_tickets" ADD CONSTRAINT "production_tickets_location_id_locations_id_fk" FOREIGN KEY ("location_id") REFERENCES "public"."locations"("id") ON DELETE cascade ON UPDATE no action;
EXCEPTION
 WHEN duplicate_object THEN null;
END $$;
--> statement-breakpoint
DO $$ BEGIN
 ALTER TABLE "production_tickets" ADD CONSTRAINT "production_tickets_station_id_kitchen_stations_id_fk" FOREIGN KEY ("station_id") REFERENCES "public"."kitchen_stations"("id") ON DELETE restrict ON UPDATE no action;
EXCEPTION
 WHEN duplicate_object THEN null;
END $$;
--> statement-breakpoint
DO $$ BEGIN
 ALTER TABLE "production_tickets" ADD CONSTRAINT "production_tickets_source_order_id_orders_id_fk" FOREIGN KEY ("source_order_id") REFERENCES "public"."orders"("id") ON DELETE cascade ON UPDATE no action;
EXCEPTION
 WHEN duplicate_object THEN null;
END $$;
--> statement-breakpoint
DO $$ BEGIN
 ALTER TABLE "production_tickets" ADD CONSTRAINT "production_tickets_table_id_tables_id_fk" FOREIGN KEY ("table_id") REFERENCES "public"."tables"("id") ON DELETE set null ON UPDATE no action;
EXCEPTION
 WHEN duplicate_object THEN null;
END $$;
--> statement-breakpoint
DO $$ BEGIN
 ALTER TABLE "production_tickets" ADD CONSTRAINT "production_tickets_operator_id_employees_id_fk" FOREIGN KEY ("operator_id") REFERENCES "public"."employees"("id") ON DELETE set null ON UPDATE no action;
EXCEPTION
 WHEN duplicate_object THEN null;
END $$;
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "central_admin_users_email_idx" ON "central_admin_users" USING btree ("email");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "production_ticket_items_ticket_idx" ON "production_ticket_items" USING btree ("production_ticket_id");--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "production_ticket_items_ticket_source_item_idx" ON "production_ticket_items" USING btree ("production_ticket_id","source_order_item_id");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "production_ticket_items_source_item_idx" ON "production_ticket_items" USING btree ("source_order_item_id");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "production_tickets_tenant_location_idx" ON "production_tickets" USING btree ("tenant_id","location_id");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "production_tickets_station_status_idx" ON "production_tickets" USING btree ("station_id","status");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "production_tickets_order_idx" ON "production_tickets" USING btree ("source_order_id");--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "production_tickets_round_station_idx" ON "production_tickets" USING btree ("source_round_id","station_id");