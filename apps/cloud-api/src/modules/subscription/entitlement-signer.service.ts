import { Injectable } from '@nestjs/common';
import * as crypto from 'node:crypto';
import { Ed25519Service } from '../../common/crypto/ed25519.service';
import type { EntitlementSnapshot } from '@pos/entitlement-contracts';

/**
 * Builds the canonical entitlement payload, computes its hash, and signs it.
 * Key ordering is made deterministic so verification is reproducible.
 */

/**
 * cloud-api's entitlement payload shape. Previously this was a locally
 * defined interface duplicating `@pos/entitlement-contracts`'s
 * `EntitlementSnapshot` field-for-field; now it's a direct alias of the
 * canonical shared type so both stay in sync. Signing/verification here
 * still uses `Ed25519Service` (raw Ed25519), not
 * `@pos/entitlement-contracts`'s WebCrypto-based `verifyEntitlementSignature`
 * (which only supports RS/ES algorithms, not EdDSA) — see
 * docs/superpowers/specs/2026-08-17-module-registry-wiring-investigation.md.
 */
export type EntitlementPayload = EntitlementSnapshot;

export interface SignedEntitlementResult {
  payload: EntitlementPayload;
  snapshotHash: string;
  signature: string;
  issuerKeyId: string;
  issuedAt: Date;
  expiresAt: Date;
}

@Injectable()
export class EntitlementSignerService {
  constructor(private readonly ed25519: Ed25519Service) {}

  /**
   * Canonicalize an object by sorting its keys recursively.
   * Produces a stable JSON string for hashing/signing.
   */
  canonicalize(value: unknown): string {
    if (value === null || typeof value !== 'object') {
      return JSON.stringify(value);
    }
    if (Array.isArray(value)) {
      return '[' + value.map((v) => this.canonicalize(v)).join(',') + ']';
    }
    const keys = Object.keys(value as Record<string, unknown>).sort();
    const pairs = keys.map(
      (k) => JSON.stringify(k) + ':' + this.canonicalize((value as Record<string, unknown>)[k])
    );
    return '{' + pairs.join(',') + '}';
  }

  /**
   * Build & sign the entitlement payload.
   */
  sign(
    tenantId: string,
    subscriptionId: string,
    status: 'active' | 'suspended' | 'expired',
    validFrom: Date,
    validUntil: Date,
    features: string[],
    moduleEntitlements: EntitlementPayload['module_entitlements'],
    options: {
      revision: number;
      locationsLimit: number | null;
      usersLimit: number | null;
      privateKey: string;
      keyId: string;
    }
  ): SignedEntitlementResult {
    const issuedAt = new Date();
    const payload: EntitlementPayload = {
      tenant_id: tenantId,
      subscription_id: subscriptionId,
      status,
      revision: options.revision,
      valid_from: validFrom.toISOString(),
      valid_until: validUntil.toISOString(),
      issued_at: issuedAt.toISOString(),
      features: [...features].sort(),
      locations_limit: options.locationsLimit,
      users_limit: options.usersLimit,
      module_entitlements: moduleEntitlements,
      nonce: crypto.randomUUID(),
      key_id: options.keyId,
    };

    const canonical = this.canonicalize(payload);
    const snapshotHash = crypto.createHash('sha256').update(canonical).digest('hex');
    const signature = this.ed25519.sign(options.privateKey, canonical);

    return {
      payload,
      snapshotHash,
      signature,
      issuerKeyId: options.keyId,
      issuedAt,
      expiresAt: validUntil,
    };
  }
}
