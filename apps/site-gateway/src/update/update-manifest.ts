import * as crypto from 'node:crypto';

/**
 * Update channels, per ADR-0021 / Phase 8 §22 (same channel model as
 * central-admin-web's staged rollout: internal -> pilot -> stable).
 */
export type UpdateChannel = 'internal' | 'pilot' | 'stable';

/**
 * The manifest published alongside a bundle at
 * updates/{channel}/site-gateway/{version}/manifest.json (ADR-0021, "Accepted:
 * reuse the existing release pipeline's artifacts").
 *
 * `signature` is a base64 Ed25519 signature over the canonicalized JSON of
 * every OTHER field (see `canonicalize`/`manifestPayload`), produced with the
 * same keypair/algorithm as EntitlementSignerService
 * (apps/cloud-api/src/modules/subscription/entitlement-signer.service.ts):
 * raw Ed25519 (node:crypto `sign(null, ...)` / `verify(null, ...)`), public
 * key as base64-encoded SPKI DER. Site Gateway has no dependency on
 * cloud-api's Nest module, so the verification primitive is reimplemented
 * here against Node's built-in `crypto` using the exact same key format and
 * algorithm rather than inventing a new scheme.
 */
export interface UpdateManifest {
  version: string;
  channel: UpdateChannel;
  bundleUrl: string;
  bundleSha256: string;
  publishedAt: string;
  /** Identifies which baked-in public key to verify against (ADR-0019 rotation). */
  keyId: string;
  signature: string;
}

export type UpdateManifestPayload = Omit<UpdateManifest, 'signature'>;

/**
 * Canonicalize an object by recursively sorting its keys, producing a stable
 * JSON string for hashing/signing. Mirrors
 * EntitlementSignerService.canonicalize exactly, so the same signing
 * approach on the cloud-api/release-pipeline side produces a payload this
 * verifier can check without a shared canonicalization library.
 */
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

function manifestPayload(manifest: UpdateManifest): UpdateManifestPayload {
  const { signature: _signature, ...payload } = manifest;
  return payload;
}

/**
 * Verify a manifest's Ed25519 signature against a baked-in trusted public
 * key. `publicKeyB64` is a base64-encoded SPKI DER key, exactly the format
 * Ed25519Service.generateKeyPair() produces on the cloud-api side.
 *
 * Returns false (never throws) on any malformed input, wrong key, or
 * tampered payload — callers must treat "not true" as "do not trust this
 * manifest", per ADR-0021 step 3.
 */
export function verifyManifestSignature(manifest: UpdateManifest, publicKeyB64: string): boolean {
  try {
    const canonical = canonicalize(manifestPayload(manifest));
    const keyDer = Buffer.from(publicKeyB64, 'base64');
    const publicKey = crypto.createPublicKey({
      key: keyDer,
      format: 'der',
      type: 'spki',
    });
    const signature = Buffer.from(manifest.signature, 'base64');
    return crypto.verify(null, Buffer.from(canonical, 'utf8'), publicKey, signature);
  } catch {
    return false;
  }
}

/**
 * Sign a manifest payload with a base64 PKCS8 Ed25519 private key. Only used
 * by tests and by the release pipeline's own signing step (not by the
 * Gateway at runtime — the Gateway only ever verifies).
 */
export function signManifestPayload(payload: UpdateManifestPayload, privateKeyB64: string): string {
  const canonical = canonicalize(payload);
  const keyDer = Buffer.from(privateKeyB64, 'base64');
  const privateKey = crypto.createPrivateKey({
    key: keyDer,
    format: 'der',
    type: 'pkcs8',
  });
  return crypto.sign(null, Buffer.from(canonical, 'utf8'), privateKey).toString('base64');
}

/**
 * Verify a downloaded bundle's SHA-256 against the (already
 * signature-trusted) manifest — ADR-0021 step 4.
 */
export function verifyBundleChecksum(bundleBytes: Buffer, manifest: UpdateManifest): boolean {
  const actual = crypto.createHash('sha256').update(bundleBytes).digest('hex');
  return actual === manifest.bundleSha256;
}
