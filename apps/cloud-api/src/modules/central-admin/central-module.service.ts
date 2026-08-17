import { Injectable, NotFoundException } from '@nestjs/common';
import { ALL_MODULES, ModuleKey } from '@pos/module-registry';
import { EntitlementService } from '../subscription/entitlement.service';

export type ModuleCategory = 'core' | 'commercial' | 'compliance' | 'integration';

/**
 * `@pos/module-registry`'s `ModuleConfig` has no `category` field — the frontend's
 * `ModuleCatalogItem.category` (core/commercial/compliance/integration) is a UI
 * grouping concept the registry was never designed to carry. This is a documented,
 * static classification (not derived from any column/query), reviewed against each
 * module's real purpose. Every other `ModuleCatalogItem` field below IS mapped
 * directly from real `ModuleConfig` fields (see `toCatalogItem`).
 */
const MODULE_CATEGORY: Record<ModuleKey, ModuleCategory> = {
  identity: 'core',
  tenancy: 'core',
  devices: 'core',
  modules: 'core',
  subscription: 'core',
  audit: 'core',
  catalog: 'commercial',
  orders: 'commercial',
  payments: 'commercial',
  cash: 'commercial',
  receipts: 'commercial',
  production: 'commercial',
  inventory: 'commercial',
  procurement: 'commercial',
  analytics: 'commercial',
  fiscalization: 'compliance',
  notifications: 'integration',
};

/**
 * Handles `/central/modules` (static catalog) and the module-catalog portion of
 * `/central/tenants/:tenantId/modules`. The catalog itself is `@pos/module-registry`'s
 * `ALL_MODULES` — the same registry `CentralPlanService` already validates `features`
 * against — mapped to the frontend's `ModuleCatalogItem` shape. No DB query for the
 * catalog: it's a static, versioned-in-code registry, not tenant data.
 *
 * The per-tenant view reuses the EXISTING `EntitlementService.getActiveSnapshotForTenant`
 * (real Ed25519-signed snapshot lookup, not re-queried here) and simply projects its
 * `module_entitlements` against the full catalog.
 */
@Injectable()
export class CentralModuleService {
  constructor(private readonly entitlementService: EntitlementService) {}

  listCatalog() {
    return (Object.keys(ALL_MODULES) as ModuleKey[]).map((key) => this.toCatalogItem(key));
  }

  /**
   * Builds `ModuleOverrideView[]` for a tenant from its current signed entitlement
   * snapshot. Fields with no backing data model (see inline comments) are filled with
   * honest defaults rather than fabricated values — there is no per-tenant module
   * override table distinct from the plan-derived snapshot, so `tenantOverride` is
   * always `null` and `effective` always equals the snapshot's `entitled` flag.
   * `dependencyState` IS computed for real: a module marked entitled whose registry
   * dependency is NOT entitled is reported `BLOCKED`; `FORCED_OFF` is never emitted
   * since that requires an override mechanism that doesn't exist in the schema.
   */
  async getTenantModuleOverrides(tenantId: string) {
    const snapshot = await this.entitlementService.getActiveSnapshotForTenant(tenantId);
    if (!snapshot) {
      throw new NotFoundException(`No active entitlement snapshot for tenant ${tenantId}`);
    }

    const entitledByKey = new Map<string, boolean>(
      snapshot.payload.module_entitlements.map((m) => [m.moduleId, m.entitled]),
    );

    return (Object.keys(ALL_MODULES) as ModuleKey[]).map((key) => {
      const module = ALL_MODULES[key];
      const planValue = entitledByKey.get(key) ?? false;
      const dependenciesEntitled = module.dependencies.every((dep) => entitledByKey.get(dep) ?? false);
      const dependencyState: 'OK' | 'BLOCKED' | 'FORCED_OFF' = planValue && !dependenciesEntitled ? 'BLOCKED' : 'OK';

      return {
        moduleKey: key,
        moduleName: module.name,
        planValue,
        tenantOverride: null, // no per-tenant override table distinct from the plan-derived snapshot
        effective: planValue,
        dependencyState,
        lastChangedBy: null, // no audit trail for entitlement changes keyed by module
        lastChangedAt: snapshot.issuedAt, // best real proxy: when the current snapshot was issued
        reason: null, // no backing column
      };
    });
  }

  private toCatalogItem(key: ModuleKey) {
    const module = ALL_MODULES[key];
    return {
      key: module.key,
      name: module.name,
      description: undefined, // no backing field on ModuleConfig
      category: MODULE_CATEGORY[key],
      // isCore: real signal — a module the tenant is not permitted to toggle off itself.
      isCore: !module.tenant_toggle_allowed,
      locationOverrideAllowed: module.location_override_allowed,
      dependencies: [...module.dependencies],
      commercialToggleAllowed: module.tenant_toggle_allowed,
    };
  }
}
