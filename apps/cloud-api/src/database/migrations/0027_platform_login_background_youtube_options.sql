-- Playback controls for the login-background youtube mode (start/end time, loop, controls
-- visibility, muted, autoplay) -- see modules/platform/platform.dto.ts for accepted ranges.

ALTER TABLE "platform_login_background" ADD COLUMN IF NOT EXISTS "youtube_start_seconds" integer NOT NULL DEFAULT 0;
--> statement-breakpoint
ALTER TABLE "platform_login_background" ADD COLUMN IF NOT EXISTS "youtube_end_seconds" integer;
--> statement-breakpoint
ALTER TABLE "platform_login_background" ADD COLUMN IF NOT EXISTS "youtube_loop" boolean NOT NULL DEFAULT true;
--> statement-breakpoint
ALTER TABLE "platform_login_background" ADD COLUMN IF NOT EXISTS "youtube_controls" boolean NOT NULL DEFAULT false;
--> statement-breakpoint
ALTER TABLE "platform_login_background" ADD COLUMN IF NOT EXISTS "youtube_muted" boolean NOT NULL DEFAULT true;
--> statement-breakpoint
ALTER TABLE "platform_login_background" ADD COLUMN IF NOT EXISTS "youtube_autoplay" boolean NOT NULL DEFAULT true;
