import { Injectable, Inject, BadRequestException, NotFoundException } from '@nestjs/common';
import { ALL_MODULES, ModuleKey } from '@pos/module-registry';
import { and, eq } from 'drizzle-orm';
import * as schema from '../../database/schema';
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
  delivery: 'integration',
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
  constructor(
    private readonly entitlementService: EntitlementService,
    @Inject('DRIZZLE_DB') private readonly db: any
  ) {}

  listCatalog() {
    return (Object.keys(ALL_MODULES) as ModuleKey[]).map((key) => this.toCatalogItem(key));
  }

  /**
   * Builds `ModuleOverrideView[]` for a tenant from its current signed entitlement
   * snapshot PLUS the real central-tenant-override rows in `tenant_module_settings`
   * (see ModuleGuard's doc comment for the full precedence chain this mirrors).
   *
   * `tenantOverride` reflects the central-admin row's `enabled` flag (`null` if no
   * central-admin row exists for that module — i.e. "no active override", not
   * "disabled"). `effective` folds the plan value through the same central-override
   * rule ModuleGuard applies: a central row with `enabled: false` forces the module
   * off even if the plan entitles it; a central row with `enabled: true` (or no row)
   * never grants anything the plan didn't already include. `dependencyState` is
   * `BLOCKED` when a dependency is plan-entitled-but-missing, and now `FORCED_OFF`
   * for real when a dependency is centrally overridden off. `lastChangedBy`/
   * `lastChangedAt`/`reason` come from the central-admin row when present, falling
   * back to the snapshot's `issuedAt` (best available proxy) when there is no override.
   */
  async getTenantModuleOverrides(tenantId: string) {
    const snapshot = await this.entitlementService.getActiveSnapshotForTenant(tenantId);
    if (!snapshot) {
      throw new NotFoundException(`No active entitlement snapshot for tenant ${tenantId}`);
    }

    const entitledByKey = new Map<string, boolean>(
      snapshot.payload.module_entitlements.map((m) => [m.moduleId, m.entitled])
    );

    const centralRows: Array<{
      moduleKey: string;
      enabled: boolean;
      setBy: string;
      setAt: Date;
      reason: string | null;
    }> = await this.db
      .select()
      .from(schema.tenantModuleSettings)
      .where(
        and(
          eq(schema.tenantModuleSettings.tenantId, tenantId),
          eq(schema.tenantModuleSettings.setByActorType, 'central_admin')
        )
      );
    const centralByKey = new Map(centralRows.map((r) => [r.moduleKey, r]));

    // Effective-off-by-central-override per module, computed once so
    // dependencyState can see it for dependencies too.
    const forcedOffByCentral = (key: string): boolean => centralByKey.get(key)?.enabled === false;

    return (Object.keys(ALL_MODULES) as ModuleKey[]).map((key) => {
      const module = ALL_MODULES[key];
      const planValue = entitledByKey.get(key) ?? false;
      const central = centralByKey.get(key) ?? null;
      const tenantOverride = central ? central.enabled : null;
      const effective = planValue && !forcedOffByCentral(key);

      const dependenciesEntitled = module.dependencies.every(
        (dep) => entitledByKey.get(dep) ?? false
      );
      const dependenciesForcedOff = module.dependencies.some((dep) => forcedOffByCentral(dep));

      let dependencyState: 'OK' | 'BLOCKED' | 'FORCED_OFF' = 'OK';
      if (planValue && dependenciesForcedOff) {
        dependencyState = 'FORCED_OFF';
      } else if (planValue && !dependenciesEntitled) {
        dependencyState = 'BLOCKED';
      }

      return {
        moduleKey: key,
        moduleName: module.name,
        planValue,
        tenantOverride,
        effective,
        dependencyState,
        lastChangedBy: central?.setBy ?? null,
        lastChangedAt: central?.setAt ?? snapshot.issuedAt,
        reason: central?.reason ?? null,
      };
    });
  }

  /**
   * Sets (upserts) the CENTRAL TENANT OVERRIDE row for `(tenantId, moduleKey)` —
   * Phase 1 §7 tier 5. `actorType` is always `'central_admin'` here; the tenant-
   * facing equivalent (`TenantModuleService.setLocalDisable`) hardcodes
   * `'tenant_admin'` instead, since a tenant admin must never be able to write a
   * central-admin row through their own endpoint.
   *
   * `moduleKey` arrives as a raw URL path segment, so it is validated against the real
   * `@pos/module-registry` catalog first — exactly as `CentralPlanService.validateFeatures`
   * already does for plan `features`. Without this, a typo'd key would write a row that
   * `getTenantModuleOverrides` can never surface (it only iterates real ALL_MODULES keys),
   * i.e. permanently invisible junk in `tenant_module_settings`.
   */
  async setCentralOverride(
    tenantId: string,
    moduleKey: string,
    data: { enabled: boolean; setBy: string; reason?: string }
  ) {
    this.assertKnownModuleKey(moduleKey);
    const now = new Date();
    const [row] = await this.db
      .insert(schema.tenantModuleSettings)
      .values({
        id: crypto.randomUUID(),
        tenantId,
        moduleKey,
        enabled: data.enabled,
        setByActorType: 'central_admin',
        setBy: data.setBy,
        setAt: now,
        reason: data.reason ?? null,
        createdAt: now,
        updatedAt: now,
      })
      .onConflictDoUpdate({
        target: [
          schema.tenantModuleSettings.tenantId,
          schema.tenantModuleSettings.moduleKey,
          schema.tenantModuleSettings.setByActorType,
        ],
        set: {
          enabled: data.enabled,
          setBy: data.setBy,
          setAt: now,
          reason: data.reason ?? null,
          updatedAt: now,
        },
      })
      .returning();
    return row;
  }

  /**
   * Mirrors CentralPlanService.validateFeatures — same registry, same BadRequestException shape.
   *
   * `hasOwnProperty`, not `in`: the `in` operator walks the prototype chain, so `'__proto__'`,
   * `'toString'`, `'constructor'` etc. would all "exist" in ALL_MODULES and slip through as
   * valid module keys — writing exactly the invisible junk row this check exists to prevent.
   */
  private assertKnownModuleKey(moduleKey: string): asserts moduleKey is ModuleKey {
    if (!Object.prototype.hasOwnProperty.call(ALL_MODULES, moduleKey)) {
      throw new BadRequestException(`Unknown module key: ${moduleKey}`);
    }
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
