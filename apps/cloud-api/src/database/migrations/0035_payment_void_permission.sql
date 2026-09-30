-- payments.void (2026-09-29, card + split bill). Voiding a captured payment
-- before the order closes reverses money already counted, so it gets its own
-- key instead of riding on payments.create. Existing tenants receive it here
-- (the seed only runs on demo databases); every role that can already take a
-- payment can correct one it just took. Owner/admin bypass RBAC.
--
-- Granted in both places RbacService.canAccess reads (the role_permissions
-- junction and the roles.permissions jsonb blob), exactly as 0032 does. The
-- target set is computed once before granting. Re-runnable: ON CONFLICT DO
-- NOTHING on the catalog and the junction, and jsonb || is idempotent.
DO $$
BEGIN
  INSERT INTO "permissions" ("key", "module", "description")
  VALUES ('payments.void', 'payments', 'Void a payment before the order closes')
  ON CONFLICT ("key") DO NOTHING;
END $$;
--> statement-breakpoint
DO $$
DECLARE target uuid[];
BEGIN
  target := ARRAY(
    SELECT DISTINCT r."id" FROM "roles" r
    LEFT JOIN "role_permissions" rp ON rp."role_id" = r."id" AND rp."permission_key" = 'payments.create'
    WHERE rp."role_id" IS NOT NULL OR coalesce(r."permissions" ->> 'payments.create', 'false') = 'true');
  INSERT INTO "role_permissions" ("role_id", "permission_key")
    SELECT unnest(target), 'payments.void' ON CONFLICT DO NOTHING;
  UPDATE "roles" SET "permissions" = coalesce("permissions", '{}'::jsonb) || '{"payments.void": true}'::jsonb
    WHERE "id" = ANY (target);
END $$;
