import {
  Injectable,
  CanActivate,
  ExecutionContext,
  ForbiddenException,
  Inject,
} from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { and, eq, inArray } from 'drizzle-orm';
import { getModule } from '@pos/module-registry';
import type { ModuleKey } from '@pos/module-registry';
import * as schema from '../../database/schema';
import { SKIP_AUTH_KEY } from './jwt-auth.decorator';
import { MODULE_KEY } from './module.decorator';

/**
 * Guard that asserts the tenant's active entitlement snapshot entitles the
 * module (and every module it transitively depends on, per
 * `@pos/module-registry`'s dependency graph) required by the route's
 * `@RequireModule()` decorator, then walks the rest of Phase 1 §7's
 * precedence chain on top of that:
 *
 * ```text
 * 4. CENTRAL PLAN ENTITLEMENT   (signed snapshot + static dependency graph)
 * 5. CENTRAL TENANT OVERRIDE    (tenant_module_settings, set_by_actor_type='central_admin')
 * 6. MODULE DEPENDENCIES        (folded into the chain walk below)
 * 7. LOCAL TENANT DISABLE       (tenant_module_settings, set_by_actor_type='tenant_admin')
 * 8. LOCATION DISABLE           (location_module_settings, scoped to request.locationId)
 * ```
 *
 * Tiers 1-3 (global platform block / subscription hard lock / module not
 * installed) and 9-10 (RBAC, device capability) are handled elsewhere in the
 * guard chain (SubscriptionSnapshotGuard, PermissionGuard) — see
 * app.module.ts's APP_GUARD ordering.
 *
 * Precedence rule (Phase 1 §7): "a lower tier can further restrict access,
 * but can never override a higher tier's restriction." Concretely:
 *   - a central-admin row with `enabled: false` blocks the module outright,
 *     regardless of what the tenant's own admin or a location later set;
 *   - a central-admin row with `enabled: true` (or no row at all) does NOT
 *     grant anything beyond the plan — CENTRAL TENANT OVERRIDE sits *below*
 *     CENTRAL PLAN ENTITLEMENT in the precedence order, so it can only take
 *     away access the plan already granted, never add access the plan
 *     didn't. This is a judgment call: the spec's worked example ("central
 *     system re-allows Inventory -> if the tenant admin had disabled it
 *     locally, it stays locally disabled") confirms a central "re-allow" is
 *     equivalent to *clearing the central block*, not an active grant that
 *     would outrank the tenant's own later disable — so `enabled: true`
 *     central rows are treated as "not blocking" rather than "force on";
 *   - a tenant-admin row with `enabled: false` blocks the module unless a
 *     central-admin row already did (central always wins);
 *   - a tenant-admin row with `enabled: true` re-enables a module the
 *     tenant previously disabled themselves, but (per the rule above) still
 *     cannot exceed the plan or an active central block;
 *   - a location-module-settings row (always `enabled: false` — there is no
 *     location-level "force on", see schema comment) blocks the module only
 *     for requests resolved to that location.
 *
 * Location-context limitation: this codebase has no dedicated guard/decorator
 * that resolves `request.locationId` today (unlike `request.tenantId`, which
 * `TenancyGuard` populates for every request). ModuleGuard reads
 * `request.locationId` if some future guard sets it, and otherwise falls
 * back to an `x-location-id` header if the caller sends one. Routes that
 * send neither skip tier 8 entirely (location-disable is a no-op for them,
 * not a hidden failure) — wiring a real location-context guard/decorator
 * end-to-end is out of scope for this change.
 *
 * Must run after `SubscriptionSnapshotGuard` (which attaches
 * `request.entitlementSnapshot`) and `TenancyGuard` (which attaches
 * `request.tenantId`), and before `PermissionGuard` in the guard chain —
 * see app.module.ts's APP_GUARD ordering.
 *
 * Reuses `SkipAuth()`'s metadata key as its own allowlist, matching
 * `SubscriptionSnapshotGuard`'s pattern: routes that must work without a
 * subscription (login, health, entitlement status/webhook) must also work
 * without a module check.
 */
@Injectable()
export class ModuleGuard implements CanActivate {
  constructor(
    private readonly reflector: Reflector,
    @Inject('DRIZZLE_DB') private readonly db: any
  ) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const requiredModule = this.reflector.getAllAndOverride<ModuleKey>(MODULE_KEY, [
      context.getHandler(),
      context.getClass(),
    ]);

    if (!requiredModule) {
      // No module requirement declared -> guard is a no-op, same as PermissionGuard.
      return true;
    }

    const skip = this.reflector.getAllAndOverride<boolean>(SKIP_AUTH_KEY, [
      context.getHandler(),
      context.getClass(),
    ]);
    if (skip) return true;

    const request = context.switchToHttp().getRequest();
    const snapshot = request.entitlementSnapshot;

    if (!snapshot?.payload) {
      // Should not happen: SubscriptionSnapshotGuard runs first and would
      // already have thrown if there were no valid snapshot. Fail closed.
      throw new ForbiddenException('No entitlement snapshot available for module check');
    }

    const payload = snapshot.payload;
    const chain = this.collectDependencyChain(requiredModule);

    // Tier 4: CENTRAL PLAN ENTITLEMENT (+ tier 6 MODULE DEPENDENCIES: every
    // module in the transitive chain, including the target, must be plan-entitled).
    for (const key of chain) {
      if (!this.isModuleEntitled(payload, key)) {
        throw new ForbiddenException(
          key === requiredModule
            ? `Module '${requiredModule}' is not entitled for this tenant`
            : `Module '${requiredModule}' requires dependency '${key}', which is not entitled for this tenant`
        );
      }
    }

    await this.checkOverrides(requiredModule, chain, request);

    return true;
  }

  /**
   * Tiers 5/7/8: central-tenant-override / local-tenant-disable /
   * location-disable. Only runs when `request.tenantId` is resolvable (it
   * always is on a real request, via `TenancyGuard`) — tests/contexts with
   * no tenant context skip straight through, same fail-open-on-missing-context
   * behavior as the rest of this codebase's optional tiers.
   */
  private async checkOverrides(
    requiredModule: ModuleKey,
    chain: ModuleKey[],
    request: any
  ): Promise<void> {
    const tenantId: string | undefined = request.tenantId;
    if (!tenantId) return;

    const tenantRows = await this.db
      .select()
      .from(schema.tenantModuleSettings)
      .where(
        and(
          eq(schema.tenantModuleSettings.tenantId, tenantId),
          inArray(schema.tenantModuleSettings.moduleKey, chain)
        )
      );

    const locationId: string | undefined = request.locationId ?? request.headers?.['x-location-id'];
    let locationRows: any[] = [];
    if (locationId) {
      locationRows = await this.db
        .select()
        .from(schema.locationModuleSettings)
        .where(
          and(
            eq(schema.locationModuleSettings.locationId, locationId),
            inArray(schema.locationModuleSettings.moduleKey, chain)
          )
        );
    }

    for (const key of chain) {
      const label =
        key === requiredModule
          ? `Module '${requiredModule}'`
          : `Module '${requiredModule}''s dependency '${key}'`;

      // Tier 5: CENTRAL TENANT OVERRIDE. `enabled: false` blocks outright;
      // `enabled: true` (or no row) means "not centrally blocked" — see the
      // class-level doc comment for why central override can only take
      // access away, never grant it.
      const centralRow = tenantRows.find(
        (r: any) => r.moduleKey === key && r.setByActorType === 'central_admin'
      );
      if (centralRow && centralRow.enabled === false) {
        throw new ForbiddenException(`${label} is disabled for this tenant by central override`);
      }

      // Tier 7: LOCAL TENANT DISABLE. The tenant's own admin voluntarily
      // turned this module off.
      const tenantRow = tenantRows.find(
        (r: any) => r.moduleKey === key && r.setByActorType === 'tenant_admin'
      );
      if (tenantRow && tenantRow.enabled === false) {
        throw new ForbiddenException(`${label} is disabled for this tenant`);
      }

      // Tier 8: LOCATION DISABLE. Only checked when a locationId is
      // resolvable for this request (see location-context limitation above).
      if (locationId) {
        const locationRow = locationRows.find((r: any) => r.moduleKey === key);
        if (locationRow && locationRow.enabled === false) {
          throw new ForbiddenException(`${label} is disabled for this location`);
        }
      }
    }
  }

  /**
   * Transitive closure of a module's dependencies (including the module
   * itself), per `@pos/module-registry`'s static dependency graph.
   */
  private collectDependencyChain(key: ModuleKey): ModuleKey[] {
    const seen = new Set<ModuleKey>();
    const stack: ModuleKey[] = [key];

    while (stack.length > 0) {
      const current = stack.pop() as ModuleKey;
      if (seen.has(current)) continue;
      seen.add(current);

      const module = getModule(current);
      if (module) {
        for (const dep of module.dependencies) {
          if (!seen.has(dep)) stack.push(dep);
        }
      }
    }

    return Array.from(seen);
  }

  private isModuleEntitled(
    payload: {
      module_entitlements?: Array<{ moduleId: string; entitled: boolean }>;
      features?: string[];
    },
    key: ModuleKey
  ): boolean {
    const detailed = payload.module_entitlements?.find((m) => m.moduleId === key);
    if (detailed) return detailed.entitled;
    return payload.features?.includes(key) ?? false;
  }
}
