ALTER TABLE "production_ticket_items" ADD COLUMN IF NOT EXISTS "recalled_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "production_ticket_items" ADD COLUMN IF NOT EXISTS "recall_reason" varchar(255);--> statement-breakpoint
ALTER TABLE "production_ticket_items" ADD COLUMN IF NOT EXISTS "recall_count" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "production_ticket_items" ADD COLUMN IF NOT EXISTS "cancel_reason" varchar(255);
