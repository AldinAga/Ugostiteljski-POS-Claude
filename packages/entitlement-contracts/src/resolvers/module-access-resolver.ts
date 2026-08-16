/**
 * Module Access Resolver - Fine-grained module access control
 */

import type { EntitlementSnapshot, ModuleId } from '../types/entitlement-snapshot.js';

/**
 * Context for module access resolution
 */
export interface ModuleAccessContext {
  /** Tenant identifier */
  tenant: string;
  /** Location identifier (optional, for location-specific checks) */
  location?: string;
  /** Module being accessed */
  module: ModuleId;
  /** User identifier */
  user: string;
  /** Device identifier (optional) */
  device?: string;
  /** Additional context */
  metadata?: Record<string, unknown>;
}

/**
 * Result of module access resolution
 */
export interface ModuleAccessResult {
  /** Whether access is allowed */
  allowed: boolean;
  /** Reason for denial (if denied) */
  reason?: string;
  /** Features enabled for this module (if allowed) */
  features?: Record<string, boolean>;
  /** Usage limits for this module */
  limits?: Record<string, number>;
  /** Additional details */
  details?: Record<string, unknown>;
}

/**
 * Module Access Resolver interface
 * Implementations provide fine-grained module-level access control
 *
 * @example
 * ```typescript
 * class DefaultModuleAccessResolver implements ModuleAccessResolver {
 *   resolve(
 *     entitlement: EntitlementSnapshot,
 *     context: ModuleAccessContext
 *   ): Promise<ModuleAccessResult> {
 *     // Check if module is in features list
 *     if (!entitlement.features.includes(context.module)) {
 *       return { allowed: false, reason: 'Module not entitled' };
 *     }
 *
 *     // Find module entitlement details
 *     const moduleEntitlement = entitlement.module_entitlements.find(
 *       m => m.moduleId === context.module
 *     );
 *
 *     if (!moduleEntitlement?.entitled) {
 *       return { allowed: false, reason: 'Module entitlement disabled' };
 *     }
 *
 *     return {
 *       allowed: true,
 *       features: moduleEntitlement.features,
 *       limits: moduleEntitlement.limits
 *     };
 *   }
 * }
 * ```
 */
export interface ModuleAccessResolver {
  /**
   * Resolve module access based on entitlement and context
   *
   * @param entitlement - The entitlement snapshot to check against
   * @param context - The access context
   * @returns Promise resolving to the access result
   */
  resolve(
    entitlement: EntitlementSnapshot,
    context: ModuleAccessContext
  ): Promise<ModuleAccessResult>;
}

/**
 * Default implementation of ModuleAccessResolver
 * Provides standard module entitlement checking
 */
export class DefaultModuleAccessResolver implements ModuleAccessResolver {
  async resolve(
    entitlement: EntitlementSnapshot,
    context: ModuleAccessContext
  ): Promise<ModuleAccessResult> {
    // Check tenant match
    if (entitlement.tenant_id !== context.tenant) {
      return {
        allowed: false,
        reason: `Tenant mismatch: expected ${context.tenant}, got ${entitlement.tenant_id}`,
      };
    }

    // Check if module is in the features list (quick check)
    if (!entitlement.features.includes(context.module)) {
      return {
        allowed: false,
        reason: `Module '${context.module}' is not entitled for this tenant`,
        details: {
          entitledModules: entitlement.features,
          requestedModule: context.module,
        },
      };
    }

    // Find detailed module entitlement
    const moduleEntitlement = entitlement.module_entitlements.find(
      (m) => m.moduleId === context.module
    );

    if (!moduleEntitlement) {
      // Module is in features list but no detailed entitlement found
      // This is allowed - return basic access
      return {
        allowed: true,
        details: { accessLevel: 'basic' },
      };
    }

    if (!moduleEntitlement.entitled) {
      return {
        allowed: false,
        reason: `Module '${context.module}' entitlement is disabled`,
        details: { moduleId: context.module },
      };
    }

    // Return full access with features and limits
    return {
      allowed: true,
      features: moduleEntitlement.features,
      limits: moduleEntitlement.limits,
      details: { accessLevel: 'full' },
    };
  }
}

/**
 * Creates a module access resolver with custom logic
 *
 * @param customResolver - Custom resolution function
 * @returns ModuleAccessResolver implementation
 *
 * @example
 * ```typescript
 * const resolver = createModuleAccessResolver(async (entitlement, context) => {
 *   // Custom logic here
 *   if (context.location && !isLocationEnabled(entitlement, context.location)) {
 *     return { allowed: false, reason: 'Location not enabled' };
 *   }
 *   return defaultResolver.resolve(entitlement, context);
 * });
 * ```
 */
export function createModuleAccessResolver(
  customResolver: (
    entitlement: EntitlementSnapshot,
    context: ModuleAccessContext
  ) => Promise<ModuleAccessResult>
): ModuleAccessResolver {
  return {
    resolve: customResolver,
  };
}
