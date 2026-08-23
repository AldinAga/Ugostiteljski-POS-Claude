import type { Config } from '../config/index.js';
import { EntitlementCacheService } from './entitlement-cache.js';

export interface ResolveParams {
  tenantId: string;
  locationId?: string;
  moduleKey: string;
  userId?: string;
  deviceId?: string;
}

export interface ModuleAccessResult {
  enabled: boolean;
  reason?: string;
  config?: Record<string, unknown>;
}

/**
 * ModuleAccessResolver — projects cached entitlement into per-module access.
 * Business modules should not know crypto details of entitlement snapshots.
 */
export class ModuleAccessResolver {
  constructor(
    private readonly config: Config,
    private readonly entitlementCache: EntitlementCacheService
  ) {}

  resolve(params: ResolveParams): ModuleAccessResult {
    const tenantId = params.tenantId || this.config.TENANT_ID;
    if (!tenantId) {
      return { enabled: false, reason: 'NO_TENANT' };
    }

    const result = this.entitlementCache.getActiveSnapshot(tenantId);
    if (!result.snapshot) {
      return {
        enabled: false,
        reason:
          result.error === 'CLOCK_TAMPER_SUSPECTED'
            ? 'CLOCK_TAMPER_SUSPECTED'
            : 'NO_VALID_ENTITLEMENT',
      };
    }

    const snapshot = result.snapshot;
    if (snapshot.status === 'suspended') {
      return { enabled: false, reason: 'ENTITLEMENT_SUSPENDED' };
    }
    if (snapshot.status === 'expired') {
      return { enabled: false, reason: 'ENTITLEMENT_EXPIRED' };
    }

    const modules = snapshot.module_entitlements ?? [];
    const entry = modules.find((m) => m.moduleId === params.moduleKey);

    if (entry) {
      if (!entry.entitled) {
        return { enabled: false, reason: 'MODULE_DISABLED_BY_CENTRAL' };
      }
      return {
        enabled: true,
        config: {
          features: entry.features ?? {},
          limits: entry.limits ?? {},
          locations_limit: snapshot.locations_limit,
          users_limit: snapshot.users_limit,
        },
      };
    }

    // Fallback: feature list contains module key
    if ((snapshot.features ?? []).includes(params.moduleKey)) {
      return {
        enabled: true,
        config: {
          locations_limit: snapshot.locations_limit,
          users_limit: snapshot.users_limit,
        },
      };
    }

    return { enabled: false, reason: 'MODULE_DISABLED_BY_CENTRAL' };
  }

  isEnabled(moduleKey: string, tenantId?: string): boolean {
    return this.resolve({
      tenantId: tenantId ?? this.config.TENANT_ID ?? '',
      moduleKey,
    }).enabled;
  }
}
