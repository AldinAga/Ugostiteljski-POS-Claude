import { createPublicKey, verify as cryptoVerify } from 'crypto';

/**
 * Canonical JSON and Ed25519 verification for documents cloud-api signs for this gateway --
 * today the employee assertions behind voids (core/employee-assertion.ts). They used to live in
 * the entitlement cache, which is gone: the licence is now a Centralni admin envelope verified by
 * @platform/licensing (JCS, raw 32-byte keys), a different format this module must not be
 * confused with.
 */

/** Recursive key-sorted JSON canonicalization matching cloud-api's signer. */
export function canonicalize(value: unknown): string {
  if (value === null || typeof value !== 'object') {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return '[' + value.map((v) => canonicalize(v)).join(',') + ']';
  }
  const keys = Object.keys(value as Record<string, unknown>).sort();
  const pairs = keys.map(
    (k) => JSON.stringify(k) + ':' + canonicalize((value as Record<string, unknown>)[k])
  );
  return '{' + pairs.join(',') + '}';
}

/**
 * Verify an Ed25519 signature. The public key is base64 SPKI DER (cloud-api's format) or PEM
 * SPKI. Never throws: a malformed key or signature is simply "not valid".
 */
export function verifyEd25519Signature(
  publicKeyInput: string,
  data: string,
  signatureBase64: string
): boolean {
  if (!publicKeyInput || !signatureBase64) return false;
  try {
    let publicKey;
    const trimmed = publicKeyInput.trim();
    if (trimmed.includes('BEGIN PUBLIC KEY')) {
      publicKey = createPublicKey(trimmed);
    } else {
      const keyDer = Buffer.from(trimmed, 'base64');
      publicKey = createPublicKey({
        key: keyDer,
        format: 'der',
        type: 'spki',
      });
    }
    const message = Buffer.from(data, 'utf8');
    const signature = Buffer.from(signatureBase64, 'base64');
    return cryptoVerify(null, message, publicKey, signature);
  } catch {
    return false;
  }
}
