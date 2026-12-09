-- pos.fiscal.copy and pos.fiscal.advance (fiscal till flows, 2026-12-08). Existing tenants
-- receive the catalog rows and the default grant here; the seed only runs on demo databases.
--
-- pos.fiscal.copy (reprint of a fiscal receipt as a KOPIJA): too weak for pos.payments.refund,
-- so it has its own key. Granted to every role that can already take a payment ("cashier and
-- up"), the same target rule 0035 uses for payments.void.
-- pos.fiscal.advance (advance receipt): deliberately granted to no role. It books money before
-- a sale exists; owner/admin bypass RBAC and an owner hands it to a custom role by hand.
--
-- Granted in both places RbacService.canAccess reads (the role_permissions junction and the
-- roles.permissions jsonb blob), as 0032 and 0035 do. Re-runnable: ON CONFLICT DO NOTHING on the
-- catalog and the junction, and jsonb || is idempotent.
DO $$
BEGIN
  INSERT INTO "permissions" ("key", "module", "description") VALUES
    ('pos.fiscal.copy', 'pos', 'Issue a copy of a fiscal receipt'),
    ('pos.fiscal.advance', 'pos', 'Issue an advance fiscal receipt')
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
    SELECT unnest(target), 'pos.fiscal.copy' ON CONFLICT DO NOTHING;
  UPDATE "roles" SET "permissions" = coalesce("permissions", '{}'::jsonb) || '{"pos.fiscal.copy": true}'::jsonb
    WHERE "id" = ANY (target);
END $$;
