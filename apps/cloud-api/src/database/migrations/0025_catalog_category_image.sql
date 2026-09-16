-- Categories (vrste jela/pica) can now carry a photo, same as products already could
-- (products.image_url, added long before this migration) -- surfaced in admin-web's new
-- catalog page and used as the horizontal-scroll category pill image in guest-web.

ALTER TABLE "categories" ADD COLUMN IF NOT EXISTS "image_url" text;
