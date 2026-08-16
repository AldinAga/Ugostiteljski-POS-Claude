/**
 * Entitlement Snapshot - immutable view of tenant's subscription state
 * Used for hard-lock enforcement on subscription expiration
 */

/**
 * Status of an entitlement/subscription
 */
export type EntitlementStatus = 'active' | 'suspended' | 'expired';

/**
 * Module identifier - matches module-registry module IDs
 */
export type ModuleId = string;

/**
 * Feature entitlement for a specific module
 */
export interface ModuleEntitlement {
  /** Module identifier */
  moduleId: ModuleId;
  /** Whether this module is entitled (licensed) */
  entitled: boolean;
  /** Optional feature flags within the module */
  features?: Record<string, boolean>;
  /** Usage limits for this module (if applicable) */
  limits?: Record<string, number>;
}

/**
 * Entitlement Snapshot - immutable, signed document representing tenant's subscription state
 * This is the authoritative source of truth for access control decisions
 */
export interface EntitlementSnapshot {
  /** Tenant identifier */
  tenant_id: string;
  /** Subscription identifier */
  subscription_id: string;
  /** Current status of the entitlement */
  status: EntitlementStatus;
  /** Revision number for optimistic concurrency / stale revision protection */
  revision: number;
  /** ISO 8601 timestamp when this entitlement becomes valid */
  valid_from: string;
  /** ISO 8601 timestamp when this entitlement expires */
  valid_until: string;
  /** ISO 8601 timestamp when this snapshot was issued */
  issued_at: string;
  /** Array of entitled module IDs (for quick lookup) */
  features: ModuleId[];
  /** Maximum number of locations allowed (null = unlimited) */
  locations_limit: number | null;
  /** Maximum number of users allowed (null = unlimited) */
  users_limit: number | null;
  /** Detailed module entitlements */
  module_entitlements: ModuleEntitlement[];
  /** Cryptographic nonce for uniqueness */
  nonce: string;
  /** Key identifier used for signing (enables key rotation) */
  key_id: string;
}

/**
 * Supported signature algorithms
 */
export type SignatureAlgorithm = 'RS256' | 'RS384' | 'RS512' | 'ES256' | 'ES384' | 'ES512';

/**
 * Signed Entitlement - contains the snapshot payload and its cryptographic signature
 * This is what gets distributed to and validated by site-gateways
 */
export interface SignedEntitlement {
  /** The entitlement snapshot payload */
  payload: EntitlementSnapshot;
  /** Base64-encoded signature */
  signature: string;
  /** Algorithm used for signing */
  algorithm: SignatureAlgorithm;
}
