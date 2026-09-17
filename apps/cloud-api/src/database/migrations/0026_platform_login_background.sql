-- Configurable login-screen background for admin-web/central-admin-web (platform
-- presentation, not tenant branding -- see modules/platform). Single row, id='default'.

CREATE TABLE IF NOT EXISTS "platform_login_background" (
  "id" varchar(20) PRIMARY KEY DEFAULT 'default',
  "mode" varchar(20) NOT NULL DEFAULT 'image',
  "images" jsonb NOT NULL DEFAULT '[]',
  "youtube_video_id" varchar(50),
  "updated_at" timestamp with time zone NOT NULL DEFAULT now()
);
