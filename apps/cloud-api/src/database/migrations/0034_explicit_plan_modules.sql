-- Plan tiers (decision 2026-09-28): the four built-in plans carried the legacy seed
-- map `{ locations, devices, kds, fiscal }`, which plan-features.ts reads as "every
-- module minus the two flags switched off" -- so Free was entitled to inventory,
-- procurement and delivery, and nothing separated the tiers. This rewrites them to
-- explicit arrays of registry module keys (the canonical shape CentralPlanService
-- writes). Core modules are not listed: plan-features.ts always adds them.
-- Must stay equal to PLAN_TIER_MODULES in modules/subscription/plan-tiers.ts
-- (plan-tiers.spec.ts parses this file and compares).
-- Only rows that are NOT already arrays are touched: an array means an operator has
-- set the plan's modules explicitly in central admin, and that choice wins. Plan
-- codes other than these four are left alone.
-- Existing entitlement snapshots are signed and cannot be re-signed here; run
-- `pnpm --filter cloud-api reissue:entitlements` after deploying (see src/scripts/reissue-entitlements.ts).

DO $$
BEGIN
  UPDATE "plans" SET "features" = '["devices","catalog","orders","payments","receipts"]'::jsonb, "updated_at" = now()
    WHERE "code" = 'free' AND jsonb_typeof("features") IS DISTINCT FROM 'array';
  UPDATE "plans" SET "features" = '["devices","catalog","orders","payments","receipts","cash","production","analytics","notifications"]'::jsonb, "updated_at" = now()
    WHERE "code" = 'starter' AND jsonb_typeof("features") IS DISTINCT FROM 'array';
  UPDATE "plans" SET "features" = '["devices","catalog","orders","payments","receipts","cash","production","analytics","notifications","inventory","procurement","delivery"]'::jsonb, "updated_at" = now()
    WHERE "code" = 'pro' AND jsonb_typeof("features") IS DISTINCT FROM 'array';
  UPDATE "plans" SET "features" = '["devices","catalog","orders","payments","receipts","cash","production","analytics","notifications","inventory","procurement","delivery","fiscalization","audit"]'::jsonb, "updated_at" = now()
    WHERE "code" = 'enterprise' AND jsonb_typeof("features") IS DISTINCT FROM 'array';
END $$;
