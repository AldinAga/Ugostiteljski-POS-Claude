import { Injectable, CanActivate, ExecutionContext, ForbiddenException } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { getModule } from '@pos/module-registry';
import type { ModuleKey } from '@pos/module-registry';
import { SKIP_AUTH_KEY } from './jwt-auth.decorator';
import { MODULE_KEY } from './module.decorator';

/**
 * Guard that asserts the tenant's active entitlement snapshot entitles the
 * module (and every module it transitively depends on, per
 * `@pos/module-registry`'s dependency graph) required by the route's
 * `@RequireModule()` decorator.
 *
 * Scope note (see docs/superpowers/specs/2026-08-17-module-registry-wiring-investigation.md):
 * this only checks the plan-level entitlement carried on the signed snapshot
 * (`module_entitlements[].entitled` / the `features[]` fallback) plus the
 * static dependency graph. It does NOT implement central-tenant-override,
 * location-override, or device-capability tiers from Phase 1 §56 — those
 * require DB tables (`tenant_module_settings`, `location_module_settings`,
 * etc.) that do not exist yet.
 *
 * Must run after `SubscriptionSnapshotGuard` (which attaches
 * `request.entitlementSnapshot`) and before `PermissionGuard` in the guard
 * chain — see app.module.ts's APP_GUARD ordering.
 *
 * Reuses `SkipAuth()`'s metadata key as its own allowlist, matching
 * `SubscriptionSnapshotGuard`'s pattern: routes that must work without a
 * subscription (login, health, entitlement status/webhook) must also work
 * without a module check.
 */
@Injectable()
export class ModuleGuard implements CanActivate {
  constructor(private readonly reflector: Reflector) {}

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

    for (const key of chain) {
      if (!this.isModuleEntitled(payload, key)) {
        throw new ForbiddenException(
          key === requiredModule
            ? `Module '${requiredModule}' is not entitled for this tenant`
            : `Module '${requiredModule}' requires dependency '${key}', which is not entitled for this tenant`,
        );
      }
    }

    return true;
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
    payload: { module_entitlements?: Array<{ moduleId: string; entitled: boolean }>; features?: string[] },
    key: ModuleKey,
  ): boolean {
    const detailed = payload.module_entitlements?.find((m) => m.moduleId === key);
    if (detailed) return detailed.entitled;
    return payload.features?.includes(key) ?? false;
  }
}
