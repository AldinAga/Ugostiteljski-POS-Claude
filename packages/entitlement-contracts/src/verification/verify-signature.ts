/**
 * Verification functions for entitlement validation
 */
/// <reference lib="dom" />

import type { SignedEntitlement, EntitlementSnapshot } from '../types/entitlement-snapshot.js';

/**
 * Result of signature verification
 */
export interface SignatureVerificationResult {
  /** Whether the signature is valid */
  valid: boolean;
  /** Error message if verification failed */
  error?: string;
}

/**
 * Result of expiration validation
 */
export interface ExpirationValidationResult {
  /** Whether the entitlement is not expired */
  valid: boolean;
  /** Error message if validation failed */
  error?: string;
  /** Whether the entitlement is currently within valid period */
  withinValidPeriod?: boolean;
}

/**
 * Result of revision validation
 */
export interface RevisionValidationResult {
  /** Whether the revision is valid (not stale) */
  valid: boolean;
  /** Error message if validation failed */
  error?: string;
}

/**
 * Result of tenant validation
 */
export interface TenantValidationResult {
  /** Whether the tenant matches */
  valid: boolean;
  /** Error message if validation failed */
  error?: string;
}

/**
 * Verifies the cryptographic signature of a signed entitlement
 *
 * @param signedEntitlement - The signed entitlement to verify
 * @param publicKeyProvider - Function that returns the public key for a given key_id
 * @returns Promise resolving to verification result
 *
 * @example
 * ```typescript
 * const result = await verifyEntitlementSignature(signedEntitlement, async (keyId) => {
 *   const key = await keyStore.getPublicKey(keyId);
 *   return key;
 * });
 *
 * if (!result.valid) {
 *   throw new Error(`Invalid signature: ${result.error}`);
 * }
 * ```
 */
export async function verifyEntitlementSignature(
  signedEntitlement: SignedEntitlement,
  publicKeyProvider: (keyId: string) => Promise<CryptoKey | null>
): Promise<SignatureVerificationResult> {
  try {
    const { payload, signature, algorithm } = signedEntitlement;

    // Get the public key
    const publicKey = await publicKeyProvider(payload.key_id);
    if (!publicKey) {
      return {
        valid: false,
        error: `Public key not found for key_id: ${payload.key_id}`,
      };
    }

    // Encode the payload for verification
    const payloadBytes = new TextEncoder().encode(JSON.stringify(payload));

    // Decode the signature from base64
    const signatureBytes = Uint8Array.from(atob(signature), (c) => c.charCodeAt(0));

    // Map algorithm string to WebCrypto algorithm name
    const algorithmName = getVerifyAlgorithm(algorithm);

    // Verify the signature
    const valid = await crypto.subtle.verify(
      algorithmName,
      publicKey,
      signatureBytes,
      payloadBytes
    );

    return { valid };
  } catch (err) {
    const errorMessage = err instanceof Error ? err.message : String(err);
    return {
      valid: false,
      error: `Signature verification failed: ${errorMessage}`,
    };
  }
}

/**
 * Validates that an entitlement is not expired and is within its valid period
 *
 * @param entitlement - The entitlement snapshot to validate
 * @param now - Current timestamp (defaults to current time)
 * @returns Validation result
 *
 * @example
 * ```typescript
 * const result = validateEntitlementNotExpired(entitlement);
 * if (!result.valid) {
 *   // Entitlement is expired - hard lock should trigger
 *   throw new Error('Subscription expired');
 * }
 * ```
 */
export function validateEntitlementNotExpired(
  entitlement: EntitlementSnapshot,
  now: Date = new Date()
): ExpirationValidationResult {
  const nowMs = now.getTime();
  const validFromMs = new Date(entitlement.valid_from).getTime();
  const validUntilMs = new Date(entitlement.valid_until).getTime();

  // Check if dates are valid
  if (isNaN(validFromMs) || isNaN(validUntilMs)) {
    return {
      valid: false,
      error: 'Invalid date format in entitlement',
      withinValidPeriod: false,
    };
  }

  // Check if entitlement is within valid period
  const withinValidPeriod = nowMs >= validFromMs && nowMs <= validUntilMs;

  if (!withinValidPeriod) {
    if (nowMs < validFromMs) {
      return {
        valid: false,
        error: `Entitlement not yet valid (valid from: ${entitlement.valid_from})`,
        withinValidPeriod: false,
      };
    } else {
      return {
        valid: false,
        error: `Entitlement expired (valid until: ${entitlement.valid_until})`,
        withinValidPeriod: false,
      };
    }
  }

  // Check if status allows access
  if (entitlement.status === 'expired') {
    return {
      valid: false,
      error: 'Entitlement status is expired',
      withinValidPeriod,
    };
  }

  if (entitlement.status === 'suspended') {
    return {
      valid: false,
      error: 'Entitlement status is suspended',
      withinValidPeriod,
    };
  }

  return {
    valid: true,
    withinValidPeriod: true,
  };
}

/**
 * Validates that an entitlement revision is not stale
 * Used to ensure the entitlement is the most recent version
 *
 * @param entitlement - The entitlement snapshot to validate
 * @param currentRevision - The current known revision for this tenant/subscription
 * @returns Validation result
 *
 * @example
 * ```typescript
 * const currentRevision = await getStoredRevision(tenantId);
 * const result = validateEntitlementRevision(entitlement, currentRevision);
 * if (!result.valid) {
 *   // Stale entitlement - reject and request fresh one
 *   throw new Error('Stale entitlement revision');
 * }
 * ```
 */
export function validateEntitlementRevision(
  entitlement: EntitlementSnapshot,
  currentRevision: number
): RevisionValidationResult {
  if (entitlement.revision < currentRevision) {
    return {
      valid: false,
      error: `Stale entitlement revision: ${entitlement.revision} < ${currentRevision}`,
    };
  }

  return { valid: true };
}

/**
 * Validates that an entitlement belongs to the expected tenant
 *
 * @param entitlement - The entitlement snapshot to validate
 * @param expectedTenantId - The expected tenant identifier
 * @returns Validation result
 *
 * @example
 * ```typescript
 * const result = validateEntitlementTenant(entitlement, requestTenantId);
 * if (!result.valid) {
 *   throw new Error('Tenant mismatch');
 * }
 * ```
 */
export function validateEntitlementTenant(
  entitlement: EntitlementSnapshot,
  expectedTenantId: string
): TenantValidationResult {
  if (entitlement.tenant_id !== expectedTenantId) {
    return {
      valid: false,
      error: `Tenant mismatch: expected ${expectedTenantId}, got ${entitlement.tenant_id}`,
    };
  }

  return { valid: true };
}

/**
 * Maps signature algorithm string to WebCrypto algorithm parameters
 */
function getVerifyAlgorithm(algorithm: string): AlgorithmIdentifier | RsaPssParams | EcdsaParams {
  switch (algorithm) {
    case 'RS256':
      return { name: 'RSASSA-PKCS1-v1_5' };
    case 'RS384':
      return { name: 'RSASSA-PKCS1-v1_5' };
    case 'RS512':
      return { name: 'RSASSA-PKCS1-v1_5' };
    case 'ES256':
      return { name: 'ECDSA', hash: 'SHA-256' };
    case 'ES384':
      return { name: 'ECDSA', hash: 'SHA-384' };
    case 'ES512':
      return { name: 'ECDSA', hash: 'SHA-512' };
    default:
      throw new Error(`Unsupported algorithm: ${algorithm}`);
  }
}
