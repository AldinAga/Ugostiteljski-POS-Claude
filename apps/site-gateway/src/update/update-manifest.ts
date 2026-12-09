import * as crypto from 'node:crypto';

/**
 * Update channels, per ADR-0021 / Phase 8 §22 (staged rollout:
 * internal -> pilot -> stable).
 */
export type UpdateChannel = 'internal' | 'pilot' | 'stable';

/**
 * The manifest published alongside a bundle at
 * updates/{channel}/site-gateway/{version}/manifest.json (ADR-0021, "Accepted:
 * reuse the existing release pipeline's artifacts").
 *
 * `signature` is a base64 Ed25519 signature over the canonicalized JSON of
 * every OTHER field (see `canonicalize`/`manifestPayload`): raw Ed25519
 * (node:crypto `sign(null, ...)` / `verify(null, ...)`), public key as
 * base64-encoded SPKI DER. (Phase 2 removed the entitlement signer this scheme
 * was first copied from; the format stands on its own and is checked by
 * update-manifest.test.ts.) Site Gateway has no dependency on cloud-api, so the
 * verification primitive lives here against Node's built-in `crypto`.
 */
export interface UpdateManifest {
  version: string;
  channel: UpdateChannel;
  bundleUrl: string;
  bundleSha256: string;
  /** Exact bundle size; signed with the rest, so the downloader can hard-cap the transfer. */
  bundleBytes: number;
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

/** Trusted public keys by keyId; the legacy single-key form is stored under LEGACY_ANY_KEY_ID. */
export type TrustedKeySet = ReadonlyMap<string, string>;
export const LEGACY_ANY_KEY_ID = '*';

/**
 * Parse the UPDATE_TRUSTED_PUBLIC_KEY value. Rotation form: "keyId:base64Spki" entries separated
 * by commas or whitespace (base64 never contains ':'). A bare base64 key (the pre-rotation form)
 * is kept working as a single key that does not bind keyId; migrate it to "keyId:key" to get the
 * keyId check. Entries that are not a valid Ed25519 SPKI key are dropped, never trusted.
 */
export function parseTrustedKeys(raw: string | undefined): TrustedKeySet {
  const keys = new Map<string, string>();
  for (const entry of (raw ?? '').split(/[\s,]+/).filter(Boolean)) {
    const sep = entry.indexOf(':');
    const keyId = sep === -1 ? LEGACY_ANY_KEY_ID : entry.slice(0, sep);
    const keyB64 = sep === -1 ? entry : entry.slice(sep + 1);
    try {
      const k = crypto.createPublicKey({
        key: Buffer.from(keyB64, 'base64'),
        format: 'der',
        type: 'spki',
      });
      if (keyId && k.asymmetricKeyType === 'ed25519') keys.set(keyId, keyB64);
    } catch {
      /* invalid key: not trusted */
    }
  }
  return keys;
}

export type ManifestVerdict = { ok: true } | { ok: false; reason: string };

/** Pick the key named by manifest.keyId and verify the signature; every failure carries a reason. */
export function verifyManifestWithKeys(
  manifest: UpdateManifest,
  keys: TrustedKeySet
): ManifestVerdict {
  if (keys.size === 0) return { ok: false, reason: 'no trusted update public key configured' };
  if (typeof manifest.keyId !== 'string' || manifest.keyId.length === 0) {
    return { ok: false, reason: 'manifest signature rejected: manifest has no keyId' };
  }
  const key = keys.get(manifest.keyId) ?? keys.get(LEGACY_ANY_KEY_ID);
  if (!key) {
    return { ok: false, reason: `manifest signature rejected: unknown keyId "${manifest.keyId}"` };
  }
  return verifyManifestSignature(manifest, key)
    ? { ok: true }
    : { ok: false, reason: 'manifest signature verification failed' };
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
