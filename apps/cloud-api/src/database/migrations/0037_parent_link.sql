-- POS becomes a child of Centralni admin: restaurants (tenants) now come from the parent's
-- subscriptions instead of being created by hand, and the parent decides what each one may use.
-- Two small tables carry that link.
--
-- parent_feed_cursor: how far this installation has read the parent's change feed, one row per
-- product ('pos'). The feed is read by sequence number, so the cursor is what makes a worker
-- restart resume instead of replay. It is only advanced after the row it points past was
-- handled; a row that failed stays ahead of the cursor and is retried on the next poll.
-- stuck_seq / stuck_attempts / last_error remember which row keeps failing permanently (the
-- parent refused it, or a constraint rejected it) so that after 5 consecutive attempts it can be
-- skipped instead of blocking every later subscription forever; transient failures (parent
-- unreachable) never touch them.
--
-- parent_feed_skipped: the audit trail of every row that was skipped that way, so a skipped
-- subscription is never silently lost and can be provisioned by hand.
--
-- tenant_licence_state: the last licence verdict the parent gave for a restaurant (tenants.id is
-- the parent's client id). subscription_id is kept because the parent's licence check is keyed by
-- client but its owner invite is keyed by subscription. status stays NULL until the first
-- successful check; readers must treat NULL as "not licensed yet", never as unlocked. When the
-- parent is unreachable this row is left exactly as it was -- the grace window is read from it.
CREATE TABLE IF NOT EXISTS "parent_feed_cursor" (
  "product" text PRIMARY KEY NOT NULL,
  "since" bigint NOT NULL,
  "stuck_seq" bigint,
  "stuck_attempts" integer DEFAULT 0 NOT NULL,
  "last_error" text,
  "updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "parent_feed_skipped" (
  "seq" bigint PRIMARY KEY NOT NULL,
  "client_id" uuid,
  "subscription_id" uuid,
  "kind" text,
  "code" text,
  "message" text,
  "skipped_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "tenant_licence_state" (
  "tenant_id" uuid PRIMARY KEY NOT NULL REFERENCES "tenants"("id") ON DELETE CASCADE,
  "subscription_id" uuid NOT NULL,
  "status" text,
  "subscription_status" text,
  "modules" jsonb DEFAULT '[]'::jsonb NOT NULL,
  "limits" jsonb DEFAULT '{}'::jsonb NOT NULL,
  "current_period_end" timestamp with time zone,
  "grace_until" timestamp with time zone,
  "checked_at" timestamp with time zone
);
