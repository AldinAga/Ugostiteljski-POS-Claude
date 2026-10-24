-- POS no longer has its own central admin. Restaurants, modules and licences come from
-- Centralni admin (migration 0037: tenant_licence_state, read by LicenceGuard), so the tables
-- the old operator screens and the licence signer used are dropped here:
--
--   entitlement_snapshots, entitlement_public_keys  - POS-signed licences and their keys; the
--                                                      site gateway now verifies Centralni admin's
--                                                      licence format instead
--   subscriptions, plans, plan_code, subscription_status
--                                                    - billing lived in POS; it lives in the parent
--   central_admin_users, central_admin_role         - POS's own operator accounts
--   platform_login_background, platform_turnstile_settings
--                                                    - edited from the old operator screen; now
--                                                      environment configuration (LOGIN_BACKGROUND_URL,
--                                                      TURNSTILE_SITE_KEY, TURNSTILE_SECRET)
--
-- POS is not in production (spec section 2), so there is no data to carry over. Order follows
-- the foreign keys: snapshots reference subscriptions, subscriptions reference plans. Nothing
-- that is kept references any of these tables (crash_reports, kept for Centralni admin's
-- phase-3 viewer, has no foreign keys to them).
--
-- tenant_module_settings rows written by the old operator UI are deleted: ModuleGuard no longer
-- reads them (switching a module off from above is now the licence's job), and a stale "off"
-- row with no screen left to clear it would be invisible. The enum label itself stays --
-- Postgres cannot drop an enum value without rewriting the column, and the code no longer
-- writes it. crash_report_app keeps the retired web app's label for the same reason.
DELETE FROM "tenant_module_settings" WHERE "set_by_actor_type"::text = 'central_admin';
--> statement-breakpoint
DROP TABLE IF EXISTS "entitlement_snapshots";
--> statement-breakpoint
DROP TABLE IF EXISTS "entitlement_public_keys";
--> statement-breakpoint
DROP TABLE IF EXISTS "subscriptions";
--> statement-breakpoint
DROP TABLE IF EXISTS "plans";
--> statement-breakpoint
DROP TABLE IF EXISTS "central_admin_users";
--> statement-breakpoint
DROP TABLE IF EXISTS "platform_login_background";
--> statement-breakpoint
DROP TABLE IF EXISTS "platform_turnstile_settings";
--> statement-breakpoint
DROP TYPE IF EXISTS "plan_code";
--> statement-breakpoint
DROP TYPE IF EXISTS "subscription_status";
--> statement-breakpoint
DROP TYPE IF EXISTS "central_admin_role";
