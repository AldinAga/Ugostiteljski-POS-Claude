DO $$ BEGIN
 CREATE TYPE "public"."module_setting_actor_type" AS ENUM('central_admin', 'tenant_admin');
EXCEPTION
 WHEN duplicate_object THEN null;
END $$;
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "tenant_module_settings" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"tenant_id" uuid NOT NULL,
	"module_key" varchar(100) NOT NULL,
	"enabled" boolean NOT NULL,
	"set_by_actor_type" "module_setting_actor_type" NOT NULL,
	"set_by" varchar(100) NOT NULL,
	"set_at" timestamp with time zone DEFAULT now() NOT NULL,
	"reason" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "location_module_settings" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"tenant_id" uuid NOT NULL,
	"location_id" uuid NOT NULL,
	"module_key" varchar(100) NOT NULL,
	"enabled" boolean DEFAULT false NOT NULL,
	"set_by" varchar(100) NOT NULL,
	"set_at" timestamp with time zone DEFAULT now() NOT NULL,
	"reason" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
DO $$ BEGIN
 ALTER TABLE "tenant_module_settings" ADD CONSTRAINT "tenant_module_settings_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id") ON DELETE cascade ON UPDATE no action;
EXCEPTION
 WHEN duplicate_object THEN null;
END $$;
--> statement-breakpoint
DO $$ BEGIN
 ALTER TABLE "location_module_settings" ADD CONSTRAINT "location_module_settings_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id") ON DELETE cascade ON UPDATE no action;
EXCEPTION
 WHEN duplicate_object THEN null;
END $$;
--> statement-breakpoint
DO $$ BEGIN
 ALTER TABLE "location_module_settings" ADD CONSTRAINT "location_module_settings_location_id_locations_id_fk" FOREIGN KEY ("location_id") REFERENCES "public"."locations"("id") ON DELETE cascade ON UPDATE no action;
EXCEPTION
 WHEN duplicate_object THEN null;
END $$;
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "tenant_module_settings_tenant_module_actor_idx" ON "tenant_module_settings" USING btree ("tenant_id","module_key","set_by_actor_type");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "tenant_module_settings_tenant_idx" ON "tenant_module_settings" USING btree ("tenant_id");
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "location_module_settings_location_module_idx" ON "location_module_settings" USING btree ("location_id","module_key");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "location_module_settings_tenant_idx" ON "location_module_settings" USING btree ("tenant_id");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "location_module_settings_location_idx" ON "location_module_settings" USING btree ("location_id");
