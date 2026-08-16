/**
 * Module Enablement
 *
 * Resolves whether a module is enabled for a given tenant + location.
 *
 * A module is enabled only when:
 *   1. It is active in the canonical registry (known key, no central block),
 *   2. Its own toggle (central / tenant / location override) resolves to on,
 *   3. Every dependency is transitively enabled.
 *
 * The caller supplies per-tenant and per-location toggle maps. In Phase 0 the
 * resolver is deterministic and pure, so it is trivially testable and safe to
 * share across surfaces (web / mobile / edge).
 */

import { getModule } from './registry';
import {
  ModuleConfig,
  ModuleKey,
  ModuleStatus,
  ModuleStatusInfo,
} from './types';

/**
 * Per-tenant module toggles. Missing keys default to "enabled" unless a module
 * is centrally blocked or disallows tenant toggling.
 */
export interface TenantModuleState {
  /** Modules a tenant has switched on/off for its own tenancy. */
  readonly enabled?: ReadonlySet<ModuleKey>;
  readonly disabled?: ReadonlySet<ModuleKey>;
}

/**
 * Per-location module toggles. Only modules that allow
 * `location_override_allowed` respect these.
 */
export interface LocationModuleState {
  readonly enabled?: ReadonlySet<ModuleKey>;
  readonly disabled?: ReadonlySet<ModuleKey>;
}

/**
 * Full context needed to resolve module enablement.
 */
export interface ModuleEnablementContext {
  readonly tenant: TenantModuleState;
  readonly location: LocationModuleState;
  /** Modules centrally blocked by the platform operator. */
  readonly centrallyDisabled?: ReadonlySet<ModuleKey>;
}

/**
 * Whether a module's own toggle allows it to run.
 *
 * Resolution order (first match wins):
 *  1. centrally blocked  -> disabled
 *  2. tenant toggled off -> disabled (only if tenant toggling is allowed)
 *  3. location toggled off -> disabled (only if location override is allowed)
 *  4. otherwise -> enabled
 */
export function moduleToggleState(
  module: ModuleConfig,
  ctx: ModuleEnablementContext
): { status: ModuleStatus; reason: string } {
  if (ctx.centrallyDisabled?.has(module.key)) {
    return { status: 'disabled', reason: 'disabled centrally' };
  }

  if (
    module.tenant_toggle_allowed &&
    ctx.tenant.disabled?.has(module.key)
  ) {
    return { status: 'disabled', reason: 'disabled by tenant' };
  }

  if (
    module.location_override_allowed &&
    ctx.location.disabled?.has(module.key)
  ) {
    return { status: 'disabled', reason: 'disabled at location' };
  }

  if (
    !module.central_control_allowed &&
    ctx.tenant.enabled?.has(module.key)
  ) {
    return { status: 'disabled', reason: 'module cannot be tenant-enabled' };
  }

  return { status: 'active', reason: 'enabled' };
}

/**
 * Returns detailed status for a module within a tenant + location context.
 */
export function getModuleStatus(
  key: ModuleKey,
  ctx: ModuleEnablementContext
): ModuleStatusInfo {
  const module = getModule(key);

  if (!module) {
    return {
      key,
      status: 'deprecated',
      reason: 'unknown module key',
      dependencies: [],
      enabled: false,
    };
  }

  const toggle = moduleToggleState(module, ctx);
  if (toggle.status !== 'active') {
    return {
      key,
      status: toggle.status,
      reason: toggle.reason,
      dependencies: module.dependencies,
      enabled: false,
    };
  }

  // Every dependency must be enabled for this module to run.
  const failedDep = module.dependencies.find(
    (dep) => !isModuleEnabled(dep, ctx)
  );
  if (failedDep) {
    return {
      key,
      status: 'disabled',
      reason: `dependency "${failedDep}" is disabled`,
      dependencies: module.dependencies,
      enabled: false,
    };
  }

  return {
    key,
    status: 'active',
    reason: 'enabled',
    dependencies: module.dependencies,
    enabled: true,
  };
}

/**
 * Whether a module is enabled for the given tenant + location.
 *
 * Unknown keys resolve to `false`.
 */
export function isModuleEnabled(
  key: ModuleKey,
  ctx: ModuleEnablementContext
): boolean {
  return getModuleStatus(key, ctx).enabled;
}
