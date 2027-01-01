import {
  Injectable,
  CanActivate,
  ExecutionContext,
  ForbiddenException,
  Inject,
} from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { and, eq, inArray } from 'drizzle-orm';
import type { ModuleKey } from '@pos/module-registry';
import * as schema from '../../database/schema';
import { SKIP_AUTH_KEY } from './jwt-auth.decorator';
import { MODULE_KEY } from './module.decorator';
import { ALLOW_LAPSED_LICENCE_KEY } from './lapsed-licence.decorator';
import { SKIP_LICENCE_KEY } from '../../modules/licence/skip-licence.decorator';
import { ALLOW_BLOCKED_LICENCE_KEY } from './blocked-licence.decorator';
import { ALLOW_STORNO_LICENCE_KEY, STORNO_ALLOWED_REASONS } from './storno-licence.decorator';
import { collectDependencyChain, findLicenceBlock, findOverrideBlock } from './module-access';

/**
 * Guard that asserts the tenant's licence (request.licence, set by LicenceGuard from Centralni admin's verdict) entitles the
 * module (and every module it transitively depends on, per
 * `@pos/module-registry`'s dependency graph) required by the route's
 * `@RequireModule()` decorator, then walks the rest of Phase 1 §7's
 * precedence chain on top of that:
 *
 * ```text
 * 4. CENTRAL LICENCE            (request.licence.modules + static dependency graph)
 * 5. (retired) CENTRAL TENANT OVERRIDE -- Centralni admin now switches modules on the licence
 *    itself (tier 4), so POS keeps no per-tenant central override rows (migration 0038).
 * 6. MODULE DEPENDENCIES        (folded into the chain walk below)
 * 7. LOCAL TENANT DISABLE       (tenant_module_settings, set_by_actor_type='tenant_admin')
 * 8. LOCATION DISABLE           (location_module_settings, scoped to request.locationId)
 * ```
 *
 * Tiers 1-3 (global platform block / subscription hard lock / module not
 * installed) and 9-10 (RBAC, device capability) are handled elsewhere in the
 * guard chain (LicenceGuard, PermissionGuard) — see
 * app.module.ts's APP_GUARD ordering.
 *
 * Precedence rule (Phase 1 §7): "a lower tier can further restrict access,
 * but can never override a higher tier's restriction." Concretely:
 *   - a module missing from the licence (or one of its dependencies) is refused outright;
 *   - a tenant-admin row with `enabled: false` blocks the module;
 *   - a tenant-admin row with `enabled: true` re-enables a module the tenant
 *     previously disabled themselves, but never beyond the licence;
 *   - a location-module-settings row (always `enabled: false` -- there is no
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
 * Must run after `LicenceGuard` (which attaches
 * `request.licence`) and `TenancyGuard` (which attaches
 * `request.tenantId`), and before `PermissionGuard` in the guard chain —
 * see app.module.ts's APP_GUARD ordering.
 *
 * Reuses `SkipAuth()`'s metadata key as its own allowlist, matching
 * `LicenceGuard`'s pattern: routes that must work without a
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

    // @SkipLicence routes (GET /auth/me, GET /licence/status) answer in every licence state, so
    // LicenceGuard never sets request.licence for them and a module check would fail closed (403).
    const skipLicence = this.reflector.getAllAndOverride<boolean>(SKIP_LICENCE_KEY, [
      context.getHandler(),
      context.getClass(),
    ]);
    if (skipLicence) return true;

    const request = context.switchToHttp().getRequest();
    const licence = request.licence as
      | {
          state?: string;
          lapsedReadable?: boolean;
          reason?: string;
          parentNone?: boolean;
          modules: ReadonlySet<string>;
        }
      | undefined;

    if (!licence) {
      // Should not happen: LicenceGuard runs first and would already have thrown if the
      // restaurant had no usable licence. Fail closed.
      throw new ForbiddenException('No licence available for module check');
    }

    const chain = collectDependencyChain(requiredModule);

    // Tier 4: CENTRAL LICENCE (+ tier 6 MODULE DEPENDENCIES: every module in the transitive
    // chain, including the target, must be on the licence Centralni admin granted).
    // An EXPIRED licence carries no modules, so a route marked @AllowLapsedLicence (which
    // LicenceGuard already let through) skips this tier. Both conditions are required: the marker
    // never helps a VALID licence, and EXPIRED alone never reaches here without the marker.
    const lapsedPass =
      // lapsedReadable is only ever set on an EXPIRED licence (resolveLicence), so it is enough.
      (licence.lapsedReadable === true &&
        this.reflector.get<boolean>(ALLOW_LAPSED_LICENCE_KEY, context.getHandler()) === true) ||
      // The till set of a blocked licence (owner decision): LicenceGuard only lets it through when
      // the state is EXPIRED, and ModuleGuard re-checks that here.
      ((licence.state === 'EXPIRED' || (licence.state === 'NONE' && licence.parentNone === true)) &&
        this.reflector.get<boolean>(ALLOW_BLOCKED_LICENCE_KEY, context.getHandler()) === true);
    // Storno of an issued fiscal receipt: expired and suspended only (see storno-licence.decorator).
    const stornoPass =
      licence.state === 'EXPIRED' &&
      this.reflector.get<boolean>(ALLOW_STORNO_LICENCE_KEY, context.getHandler()) === true &&
      STORNO_ALLOWED_REASONS.has(licence.reason ?? '');
    const unlicensed =
      lapsedPass || stornoPass ? undefined : findLicenceBlock(chain, licence.modules);
    if (unlicensed) {
      throw new ForbiddenException(
        unlicensed === requiredModule
          ? `Module '${requiredModule}' is not entitled for this tenant`
          : `Module '${requiredModule}' requires dependency '${unlicensed}', which is not entitled for this tenant`
      );
    }

    await this.checkOverrides(requiredModule, chain, request);

    return true;
  }

  /**
   * Tiers 7/8: local-tenant-disable / location-disable. Only runs when `request.tenantId` is resolvable (it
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
            eq(schema.locationModuleSettings.tenantId, tenantId),
            // x-location-id comes from the client: without the tenant predicate another
            // tenant's location-disable row could block this tenant's module.
            eq(schema.locationModuleSettings.locationId, locationId),
            inArray(schema.locationModuleSettings.moduleKey, chain)
          )
        );
    }

    // Tier 7 (tenant) then tier 8 (location, only when a locationId is resolvable).
    const block = findOverrideBlock(chain, tenantRows, locationRows);
    if (block) {
      const label =
        block.key === requiredModule
          ? `Module '${requiredModule}'`
          : `Module '${requiredModule}''s dependency '${block.key}'`;
      throw new ForbiddenException(
        `${label} is disabled for this ${block.tier === 'tenant' ? 'tenant' : 'location'}`
      );
    }
  }
}
