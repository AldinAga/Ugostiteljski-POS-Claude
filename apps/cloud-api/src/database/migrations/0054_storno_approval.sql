-- Supervisor approval of a fiscal storno (2026-12-09, owner decisions in
-- docs/superpowers/specs/2026-12-08-storno-supervisor-pin-design.md section 6).
--
-- 1. pos.payments.refund.approve: the permission a supervisor's PIN must hold to approve a storno.
--    Granted by default to every role that already holds settings.manage (manager and up), in both
--    places RbacService.canAccess reads (the role_permissions junction and the roles.permissions
--    jsonb blob), exactly as 0052 did for pos.fiscal.copy. Owner/admin bypass RBAC. An owner can
--    hand the key to a shift lead by hand. Re-runnable: ON CONFLICT DO NOTHING and jsonb || are
--    idempotent.
-- 2. fiscal_documents.approved_by_employee_id: who approved the storno, mirrored from the gateway
--    event. No FK (same reason as employee_id: the employee may be deactivated or removed later).
--    NULL for every existing row and for every document that needed no approval.
DO $$
BEGIN
  INSERT INTO "permissions" ("key", "module", "description") VALUES
    ('pos.payments.refund.approve', 'pos', 'Approve a fiscal storno with a supervisor PIN')
  ON CONFLICT ("key") DO NOTHING;
END $$;
--> statement-breakpoint
DO $$
DECLARE target uuid[];
BEGIN
  target := ARRAY(
    SELECT DISTINCT r."id" FROM "roles" r
    LEFT JOIN "role_permissions" rp ON rp."role_id" = r."id" AND rp."permission_key" = 'settings.manage'
    WHERE rp."role_id" IS NOT NULL OR coalesce(r."permissions" ->> 'settings.manage', 'false') = 'true');
  INSERT INTO "role_permissions" ("role_id", "permission_key")
    SELECT unnest(target), 'pos.payments.refund.approve' ON CONFLICT DO NOTHING;
  UPDATE "roles" SET "permissions" = coalesce("permissions", '{}'::jsonb) || '{"pos.payments.refund.approve": true}'::jsonb
    WHERE "id" = ANY (target);
END $$;
--> statement-breakpoint
ALTER TABLE "fiscal_documents" ADD COLUMN IF NOT EXISTS "approved_by_employee_id" uuid;
