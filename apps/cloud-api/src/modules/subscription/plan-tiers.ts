import type { ModuleKey } from '@pos/module-registry';

/**
 * The module list of every built-in plan, as decided on 2026-09-28. This is the ONE source for
 * the seed (`database/seed.ts`) and for the spec that pins migration 0034 against it, so the
 * seeded plans, the migrated plans and the tier tests cannot drift apart.
 *
 * Core modules (identity, tenancy, modules, subscription) are deliberately absent: they are
 * added unconditionally by `entitledModuleKeys` in plan-features.ts, so no plan can withhold
 * them. Each tier is cumulative and dependency-closed together with that core set
 * (plan-tiers.spec.ts checks it against the registry).
 *
 * Product concepts with no registry module of their own ride on the module that serves them:
 * tables/venue and the QR guest menu (+ guest requests) are tenancy/catalog/orders routes;
 * shifts and cash sessions are `cash`; "basic reports" is `analytics` (there is no separate
 * advanced-analytics module); multi-location is a plan limit, not a module.
 */
const FREE: readonly ModuleKey[] = ['devices', 'catalog', 'orders', 'payments', 'receipts'];
const STARTER: readonly ModuleKey[] = [...FREE, 'cash', 'production', 'analytics', 'notifications'];
const PRO: readonly ModuleKey[] = [...STARTER, 'inventory', 'procurement', 'delivery'];
const ENTERPRISE: readonly ModuleKey[] = [...PRO, 'fiscalization', 'audit'];

export const PLAN_TIER_MODULES: Readonly<
  Record<'free' | 'starter' | 'pro' | 'enterprise', readonly ModuleKey[]>
> = {
  free: FREE,
  starter: STARTER,
  pro: PRO,
  enterprise: ENTERPRISE,
};
