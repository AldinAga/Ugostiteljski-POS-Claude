-- Fail-closed route permissions (2026-09-27). PermissionGuard lets a request
-- through when the route has no @RequirePermission, and 64 authenticated
-- routes had none -- so every employee of a tenant (a new waiter, the QR-guest
-- identity) could read the audit log, rewrite legal entities, list devices and
-- so on. Each of those routes now names a permission, and
-- require-permission-coverage.spec.ts fails the build when one is missing.
--
-- The seed only runs on demo databases, so this migration is what carries the
-- change to tenants that already exist: it registers the keys in the catalog
-- and grants each one to the roles that were legitimately using its routes,
-- judged by what those roles already hold. A role is granted in BOTH places
-- RbacService.canAccess reads (the role_permissions junction and the
-- roles.permissions jsonb blob), because roles written by different code paths
-- use one or the other. Owner/admin system roles bypass RBAC and need nothing.
--
-- "Holds X" below means: a role_permissions row whose key matches X, or a
-- jsonb blob entry matching X set to true. Each block computes its target
-- roles once, before granting, so a grant cannot feed its own predicate.
--
-- Every block is re-runnable: ON CONFLICT DO NOTHING on the catalog and on the
-- junction's unique (role_id, permission_key) index, and jsonb || is idempotent.
-- No helper functions on purpose: a pg_temp function would be invisible to a
-- statement that lands on another pooled connection.

DO $$
BEGIN
  INSERT INTO "permissions" ("key", "module", "description") VALUES
    ('catalog.view', 'catalog', 'Read the menu: categories, products, tax profiles'),
    ('venue.view', 'tenancy', 'Read locations, areas and tables'),
    ('audit.view', 'tenancy', 'Read and export the audit log'),
    ('kds.orders.view', 'kds', 'View KDS orders'),
    ('inventory.stock.read', 'inventory', 'View stock levels'),
    ('pos.tables.manage', 'pos', 'Manage table status')
  ON CONFLICT ("key") DO NOTHING;
END $$;
--> statement-breakpoint
-- catalog.view: the menu was readable by every role, and every client reads it
-- (pos-web, admin-web, guest-web through the "QR Gost" role). Keep that.
DO $$
DECLARE target uuid[];
BEGIN
  target := ARRAY(SELECT r."id" FROM "roles" r);
  INSERT INTO "role_permissions" ("role_id", "permission_key")
    SELECT unnest(target), 'catalog.view' ON CONFLICT DO NOTHING;
  UPDATE "roles" SET "permissions" = coalesce("permissions", '{}'::jsonb) || '{"catalog.view": true}'::jsonb
    WHERE "id" = ANY (target);
END $$;
--> statement-breakpoint
-- venue.view: pos-web loads locations/areas/tables for every staff login, so
-- every staff role keeps it. The QR-guest identity ("QR Gost", GuestService's
-- GUEST_ROLE_NAME) never called these routes and does not get it.
DO $$
DECLARE target uuid[];
BEGIN
  target := ARRAY(SELECT r."id" FROM "roles" r WHERE r."name" <> 'QR Gost');
  INSERT INTO "role_permissions" ("role_id", "permission_key")
    SELECT unnest(target), 'venue.view' ON CONFLICT DO NOTHING;
  UPDATE "roles" SET "permissions" = coalesce("permissions", '{}'::jsonb) || '{"venue.view": true}'::jsonb
    WHERE "id" = ANY (target);
END $$;
--> statement-breakpoint
-- pos.tables.manage (table QR token, table status): the floor staff -- anyone
-- who can read orders -- and venue managers who hold settings.manage.
DO $$
DECLARE target uuid[];
BEGIN
  target := ARRAY(
    SELECT r."id" FROM "roles" r
    WHERE EXISTS (SELECT 1 FROM "role_permissions" rp WHERE rp."role_id" = r."id"
                    AND rp."permission_key" IN ('orders.read', 'settings.manage'))
       OR EXISTS (SELECT 1 FROM jsonb_each_text(coalesce(r."permissions", '{}'::jsonb)) e
                  WHERE e."value" = 'true' AND e."key" IN ('orders.read', 'settings.manage')));
  INSERT INTO "role_permissions" ("role_id", "permission_key")
    SELECT unnest(target), 'pos.tables.manage' ON CONFLICT DO NOTHING;
  UPDATE "roles" SET "permissions" = coalesce("permissions", '{}'::jsonb) || '{"pos.tables.manage": true}'::jsonb
    WHERE "id" = ANY (target);
END $$;
--> statement-breakpoint
-- audit.view: the audit log names every employee's actions; only roles that
-- already administer employees or roles may read it.
DO $$
DECLARE target uuid[];
BEGIN
  target := ARRAY(
    SELECT r."id" FROM "roles" r
    WHERE EXISTS (SELECT 1 FROM "role_permissions" rp WHERE rp."role_id" = r."id"
                    AND rp."permission_key" IN ('tenancy.users.manage', 'tenancy.roles.manage'))
       OR EXISTS (SELECT 1 FROM jsonb_each_text(coalesce(r."permissions", '{}'::jsonb)) e
                  WHERE e."value" = 'true'
                    AND e."key" IN ('tenancy.users.manage', 'tenancy.roles.manage')));
  INSERT INTO "role_permissions" ("role_id", "permission_key")
    SELECT unnest(target), 'audit.view' ON CONFLICT DO NOTHING;
  UPDATE "roles" SET "permissions" = coalesce("permissions", '{}'::jsonb) || '{"audit.view": true}'::jsonb
    WHERE "id" = ANY (target);
END $$;
--> statement-breakpoint
-- inventory.stock.read: every role that already changes stock or purchasing
-- keeps reading what it changes (admin-web lager pages, owner-mobile reorder).
DO $$
DECLARE target uuid[];
BEGIN
  target := ARRAY(
    SELECT r."id" FROM "roles" r
    WHERE EXISTS (SELECT 1 FROM "role_permissions" rp WHERE rp."role_id" = r."id"
                    AND (rp."permission_key" LIKE 'inventory.%' OR rp."permission_key" LIKE 'procurement.%'))
       OR EXISTS (SELECT 1 FROM jsonb_each_text(coalesce(r."permissions", '{}'::jsonb)) e
                  WHERE e."value" = 'true'
                    AND (e."key" LIKE 'inventory.%' OR e."key" LIKE 'procurement.%')));
  INSERT INTO "role_permissions" ("role_id", "permission_key")
    SELECT unnest(target), 'inventory.stock.read' ON CONFLICT DO NOTHING;
  UPDATE "roles" SET "permissions" = coalesce("permissions", '{}'::jsonb) || '{"inventory.stock.read": true}'::jsonb
    WHERE "id" = ANY (target);
END $$;
--> statement-breakpoint
-- kds.orders.view (board, expo, items, stations, and the /ws/kds ticket): every
-- kitchen role -- one that bumps, recalls or manages stations -- keeps its screen.
DO $$
DECLARE target uuid[];
BEGIN
  target := ARRAY(
    SELECT r."id" FROM "roles" r
    WHERE EXISTS (SELECT 1 FROM "role_permissions" rp WHERE rp."role_id" = r."id"
                    AND rp."permission_key" LIKE 'kds.%')
       OR EXISTS (SELECT 1 FROM jsonb_each_text(coalesce(r."permissions", '{}'::jsonb)) e
                  WHERE e."value" = 'true' AND e."key" LIKE 'kds.%'));
  INSERT INTO "role_permissions" ("role_id", "permission_key")
    SELECT unnest(target), 'kds.orders.view' ON CONFLICT DO NOTHING;
  UPDATE "roles" SET "permissions" = coalesce("permissions", '{}'::jsonb) || '{"kds.orders.view": true}'::jsonb
    WHERE "id" = ANY (target);
END $$;
