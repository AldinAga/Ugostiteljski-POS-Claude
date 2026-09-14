import { describe, it, expect, beforeAll } from 'vitest';
import {
  verifyEntitlementSignature,
  validateEntitlementNotExpired,
  validateEntitlementRevision,
  validateEntitlementTenant,
} from './verify-signature';
import type { EntitlementSnapshot, SignedEntitlement } from '../types/entitlement-snapshot';

// This is the hard-lock enforcement path: a site-gateway trusts a signed
// entitlement snapshot to decide whether the POS stays unlocked. A broken
// verification function here is a licensing bypass, not a formality.

function makeSnapshot(overrides: Partial<EntitlementSnapshot> = {}): EntitlementSnapshot {
  return {
    tenant_id: 'tenant-1',
    subscription_id: 'sub-1',
    status: 'active',
    revision: 5,
    valid_from: new Date(Date.now() - 86_400_000).toISOString(),
    valid_until: new Date(Date.now() + 86_400_000).toISOString(),
    issued_at: new Date().toISOString(),
    features: ['pos', 'kds'],
    locations_limit: null,
    users_limit: null,
    module_entitlements: [],
    nonce: 'nonce-1',
    key_id: 'key-1',
    ...overrides,
  };
}

async function signPayload(
  privateKey: CryptoKey,
  payload: EntitlementSnapshot
): Promise<SignedEntitlement> {
  const payloadBytes = new TextEncoder().encode(JSON.stringify(payload));
  const signatureBuf = await crypto.subtle.sign(
    { name: 'ECDSA', hash: 'SHA-256' },
    privateKey,
    payloadBytes
  );
  const signature = btoa(String.fromCharCode(...new Uint8Array(signatureBuf)));
  return { payload, signature, algorithm: 'ES256' };
}

describe('verifyEntitlementSignature', () => {
  let publicKey: CryptoKey;
  let privateKey: CryptoKey;
  let otherPublicKey: CryptoKey;

  beforeAll(async () => {
    const keyPair = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, [
      'sign',
      'verify',
    ]);
    publicKey = keyPair.publicKey;
    privateKey = keyPair.privateKey;

    const otherPair = await crypto.subtle.generateKey(
      { name: 'ECDSA', namedCurve: 'P-256' },
      true,
      ['sign', 'verify']
    );
    otherPublicKey = otherPair.publicKey;
  });

  it('accepts a correctly signed payload', async () => {
    const signed = await signPayload(privateKey, makeSnapshot());
    const result = await verifyEntitlementSignature(signed, async () => publicKey);
    expect(result.valid).toBe(true);
    expect(result.error).toBeUndefined();
  });

  it('rejects a payload signed by a different key (forged/tampered signature)', async () => {
    const signed = await signPayload(privateKey, makeSnapshot());
    const result = await verifyEntitlementSignature(signed, async () => otherPublicKey);
    expect(result.valid).toBe(false);
  });

  it('rejects a payload whose content was modified after signing', async () => {
    const signed = await signPayload(privateKey, makeSnapshot());
    const tampered: SignedEntitlement = {
      ...signed,
      payload: { ...signed.payload, features: [...signed.payload.features, 'inventory'] },
    };
    const result = await verifyEntitlementSignature(tampered, async () => publicKey);
    expect(result.valid).toBe(false);
  });

  it('reports an error when the public key cannot be found for the key_id', async () => {
    const signed = await signPayload(privateKey, makeSnapshot());
    const result = await verifyEntitlementSignature(signed, async () => null);
    expect(result.valid).toBe(false);
    expect(result.error).toContain('Public key not found');
  });

  it('returns a structured failure (not a throw) for an unsupported algorithm', async () => {
    const signed = await signPayload(privateKey, makeSnapshot());
    const badAlgo: SignedEntitlement = { ...signed, algorithm: 'BOGUS' as never };
    const result = await verifyEntitlementSignature(badAlgo, async () => publicKey);
    expect(result.valid).toBe(false);
    expect(result.error).toContain('Signature verification failed');
  });
});

describe('validateEntitlementNotExpired', () => {
  it('accepts an active entitlement within its valid window', () => {
    const result = validateEntitlementNotExpired(makeSnapshot());
    expect(result.valid).toBe(true);
    expect(result.withinValidPeriod).toBe(true);
  });

  it('rejects an entitlement whose valid_until has passed', () => {
    const snapshot = makeSnapshot({
      valid_from: new Date(Date.now() - 2 * 86_400_000).toISOString(),
      valid_until: new Date(Date.now() - 86_400_000).toISOString(),
    });
    const result = validateEntitlementNotExpired(snapshot);
    expect(result.valid).toBe(false);
    expect(result.error).toContain('expired');
  });

  it('rejects an entitlement that is not yet valid', () => {
    const snapshot = makeSnapshot({
      valid_from: new Date(Date.now() + 86_400_000).toISOString(),
      valid_until: new Date(Date.now() + 2 * 86_400_000).toISOString(),
    });
    const result = validateEntitlementNotExpired(snapshot);
    expect(result.valid).toBe(false);
    expect(result.error).toContain('not yet valid');
  });

  it('rejects a suspended entitlement even if within its date window', () => {
    const result = validateEntitlementNotExpired(makeSnapshot({ status: 'suspended' }));
    expect(result.valid).toBe(false);
    expect(result.error).toContain('suspended');
  });

  it('rejects an "expired" status even if the dates are technically still current', () => {
    const result = validateEntitlementNotExpired(makeSnapshot({ status: 'expired' }));
    expect(result.valid).toBe(false);
  });

  it('rejects malformed dates instead of silently treating them as valid', () => {
    const result = validateEntitlementNotExpired(makeSnapshot({ valid_until: 'not-a-date' }));
    expect(result.valid).toBe(false);
    expect(result.error).toContain('Invalid date format');
  });

  it('accepts a caller-supplied `now`, not just the real clock', () => {
    const snapshot = makeSnapshot({
      valid_from: '2020-01-01T00:00:00.000Z',
      valid_until: '2020-12-31T00:00:00.000Z',
    });
    expect(validateEntitlementNotExpired(snapshot, new Date('2020-06-01')).valid).toBe(true);
    expect(validateEntitlementNotExpired(snapshot, new Date('2021-01-01')).valid).toBe(false);
  });
});

describe('validateEntitlementRevision', () => {
  it('accepts a revision equal to or newer than the current known revision', () => {
    expect(validateEntitlementRevision(makeSnapshot({ revision: 5 }), 5).valid).toBe(true);
    expect(validateEntitlementRevision(makeSnapshot({ revision: 6 }), 5).valid).toBe(true);
  });

  it('rejects a stale revision (prevents replaying an old entitlement)', () => {
    const result = validateEntitlementRevision(makeSnapshot({ revision: 3 }), 5);
    expect(result.valid).toBe(false);
    expect(result.error).toContain('Stale entitlement revision');
  });
});

describe('validateEntitlementTenant', () => {
  it('accepts a matching tenant', () => {
    expect(validateEntitlementTenant(makeSnapshot({ tenant_id: 't1' }), 't1').valid).toBe(true);
  });

  it('rejects a tenant mismatch (prevents cross-tenant entitlement reuse)', () => {
    const result = validateEntitlementTenant(makeSnapshot({ tenant_id: 't1' }), 't2');
    expect(result.valid).toBe(false);
    expect(result.error).toContain('Tenant mismatch');
  });
});
