-- orders.force_close (2026-12-18): closing a bill that is not fully paid is now a manager override.
-- POST /orders/:id/close and PATCH /orders/:id/status -> closed used to need only orders.send (held
-- by waiters and the QR guest role) and checked no money, so a bill with total > 0 and paid = 0
-- could be closed: revenue with no payment, no fiscal receipt and no stock deduction. Those routes
-- now claim the close like a payment does; the only way past it is this permission plus a reason.
--
-- Existing tenants receive the catalog row here (the seed only runs on demo databases). Granted to
-- manager roles only, matched by name because roles carry no key column; owner/admin are system
-- roles that bypass RBAC, and waiter/cashier/QR guest deliberately get nothing. Granted in both
-- places RbacService.canAccess reads (the role_permissions junction and the roles.permissions
-- jsonb blob), as 0052 does. Re-runnable: ON CONFLICT DO NOTHING and jsonb || are idempotent.
DO $$
BEGIN
  INSERT INTO "permissions" ("key", "module", "description") VALUES
    ('orders.force_close', 'orders', 'Close an unpaid order (manager override, reason required)')
  ON CONFLICT ("key") DO NOTHING;
END $$;
--> statement-breakpoint
DO $$
DECLARE target uuid[];
BEGIN
  target := ARRAY(
    SELECT r."id" FROM "roles" r
    WHERE r."is_system" = false
      AND lower(r."name") IN ('manager', 'menadžer', 'menadzer'));
  INSERT INTO "role_permissions" ("role_id", "permission_key")
    SELECT unnest(target), 'orders.force_close' ON CONFLICT DO NOTHING;
  UPDATE "roles" SET "permissions" = coalesce("permissions", '{}'::jsonb) || '{"orders.force_close": true}'::jsonb
    WHERE "id" = ANY (target);
END $$;
