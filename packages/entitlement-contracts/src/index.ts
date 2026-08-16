/**
 * @pos/entitlement-contracts
 *
 * Subscription and entitlement handling for the Ugostiteljski POS system.
 * Provides types, verification functions, and access-control interfaces
 * for hard-lock enforcement on subscription expiration.
 *
 * @packageDocumentation
 */

// Types
export type {
  EntitlementStatus,
  ModuleId,
  ModuleEntitlement,
  EntitlementSnapshot,
  SignatureAlgorithm,
  SignedEntitlement,
} from './types/entitlement-snapshot.js';

// Verification functions
export {
  verifyEntitlementSignature,
  validateEntitlementNotExpired,
  validateEntitlementRevision,
  validateEntitlementTenant,
} from './verification/verify-signature.js';

export type {
  SignatureVerificationResult,
  ExpirationValidationResult,
  RevisionValidationResult,
  TenantValidationResult,
} from './verification/verify-signature.js';

// Subscription Guard
export type {
  SubscriptionGuardContext,
  SubscriptionGuardResult,
  SubscriptionGuard,
} from './guards/subscription-guard.js';

export { BaseSubscriptionGuard } from './guards/subscription-guard.js';

// Module Access Resolver
export type {
  ModuleAccessContext,
  ModuleAccessResult,
  ModuleAccessResolver,
} from './resolvers/module-access-resolver.js';

export {
  DefaultModuleAccessResolver,
  createModuleAccessResolver,
} from './resolvers/module-access-resolver.js';
