-- orders.force_close (2026-12-18): closing a bill that is not fully paid is now a manager override
-- (POST /orders/:id/force-close, reason mandatory, audited). The routes POST /orders/:id/close and
-- PATCH /orders/:id/status used to need only orders.send (held by waiters and the QR guest role)
-- and checked no money, so a bill with total > 0 and paid = 0 could be closed: revenue with no
-- payment, no fiscal receipt and no stock deduction.
--
-- This migration only adds the catalog row so the key can be granted in the role editor. It grants
-- the permission to NO role: matching roles by name across every tenant would hand a destructive
-- override to whatever a tenant happened to call a low role "Manager". owner and admin are system
-- roles that bypass RBAC and can use it already; the owner gives it to their managers from the role
-- editor. Re-runnable: ON CONFLICT DO NOTHING.
DO $$
BEGIN
  INSERT INTO "permissions" ("key", "module", "description") VALUES
    ('orders.force_close', 'orders', 'Close an unpaid order (manager override, reason required)')
  ON CONFLICT ("key") DO NOTHING;
END $$;
