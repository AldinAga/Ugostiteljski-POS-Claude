/**
 * Subscription Guard - Authorization interface for subscription-based access control
 */

import type { EntitlementSnapshot } from '../types/entitlement-snapshot.js';

/**
 * Context provided to subscription guard for access decisions
 */
export interface SubscriptionGuardContext {
  /** Tenant identifier */
  tenantId: string;
  /** Location identifier (optional) */
  locationId?: string;
  /** User identifier */
  userId: string;
  /** Device identifier (optional) */
  deviceId?: string;
  /** Module being accessed (optional) */
  module?: string;
  /** Action being performed (optional) */
  action?: string;
  /** Additional context data */
  metadata?: Record<string, unknown>;
}

/**
 * Result of a subscription guard check
 */
export interface SubscriptionGuardResult {
  /** Whether access is allowed */
  allowed: boolean;
  /** Reason for denial (if denied) */
  reason?: string;
  /** Additional details about the decision */
  details?: Record<string, unknown>;
}

/**
 * Subscription Guard interface
 * Implementations enforce subscription-based access control
 *
 * @example
 * ```typescript
 * class CloudSubscriptionGuard implements SubscriptionGuard {
 *   constructor(private entitlementStore: EntitlementStore) {}
 *
 *   async check(context: SubscriptionGuardContext): Promise<SubscriptionGuardResult> {
 *     const entitlement = await this.entitlementStore.get(context.tenantId);
 *
 *     if (!entitlement) {
 *       return { allowed: false, reason: 'No entitlement found' };
 *     }
 *
 *     // Check expiration
 *     const expiration = validateEntitlementNotExpired(entitlement);
 *     if (!expiration.valid) {
 *       return { allowed: false, reason: expiration.error };
 *     }
 *
 *     // Check module access
 *     if (context.module && !entitlement.features.includes(context.module)) {
 *       return { allowed: false, reason: 'Module not entitled' };
 *     }
 *
 *     return { allowed: true };
 *   }
 * }
 * ```
 */
export interface SubscriptionGuard {
  /**
   * Check if access should be allowed based on subscription state
   *
   * @param context - The context for the access decision
   * @returns Promise resolving to the guard result
   */
  check(context: SubscriptionGuardContext): Promise<SubscriptionGuardResult>;
}

/**
 * Abstract base class for subscription guards with common validation logic
 */
export abstract class BaseSubscriptionGuard implements SubscriptionGuard {
  abstract check(context: SubscriptionGuardContext): Promise<SubscriptionGuardResult>;

  /**
   * Validates basic entitlement requirements
   * Can be called by subclasses as a first-pass validation
   */
  protected async validateBasicEntitlement(
    entitlement: EntitlementSnapshot
  ): Promise<SubscriptionGuardResult | null> {
    // Import verification functions to avoid circular dependencies
    const { validateEntitlementNotExpired } = await import('../verification/verify-signature.js');

    // Check expiration
    const expiration = validateEntitlementNotExpired(entitlement);
    if (!expiration.valid) {
      return {
        allowed: false,
        reason: expiration.error,
        details: { type: 'expiration', withinValidPeriod: expiration.withinValidPeriod },
      };
    }

    // Check status
    if (entitlement.status !== 'active') {
      return {
        allowed: false,
        reason: `Entitlement status is ${entitlement.status}`,
        details: { type: 'status', status: entitlement.status },
      };
    }

    return null; // No issues found
  }

  /**
   * Creates an allowed result with optional details
   */
  protected allowed(details?: Record<string, unknown>): SubscriptionGuardResult {
    return { allowed: true, details };
  }

  /**
   * Creates a denied result with reason
   */
  protected denied(reason: string, details?: Record<string, unknown>): SubscriptionGuardResult {
    return { allowed: false, reason, details };
  }
}
