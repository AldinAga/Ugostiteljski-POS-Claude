import { describe, it, expect } from 'vitest';
import * as crypto from 'node:crypto';
import {
  signManifestPayload,
  verifyManifestSignature,
  verifyManifestWithKeys,
  parseTrustedKeys,
  verifyBundleChecksum,
  type UpdateManifest,
  type UpdateManifestPayload,
} from './update-manifest.js';

function generateKeyPair() {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519');
  return {
    publicKey: publicKey.export({ type: 'spki', format: 'der' }).toString('base64'),
    privateKey: privateKey.export({ type: 'pkcs8', format: 'der' }).toString('base64'),
  };
}

function buildManifest(
  privateKeyB64: string,
  overrides: Partial<UpdateManifestPayload> = {}
): UpdateManifest {
  const payload: UpdateManifestPayload = {
    version: '1.2.3',
    channel: 'pilot',
    bundleUrl: 'https://updates.example.com/pilot/site-gateway/1.2.3/bundle.zip',
    bundleSha256: 'a'.repeat(64),
    bundleBytes: 1024,
    publishedAt: '2026-09-21T00:00:00.000Z',
    keyId: 'key-2026-09',
    ...overrides,
  };
  return { ...payload, signature: signManifestPayload(payload, privateKeyB64) };
}

describe('verifyManifestSignature', () => {
  it('accepts a validly signed manifest', () => {
    const { publicKey, privateKey } = generateKeyPair();
    const manifest = buildManifest(privateKey);
    expect(verifyManifestSignature(manifest, publicKey)).toBe(true);
  });

  it('rejects a manifest whose payload was tampered with after signing', () => {
    const { publicKey, privateKey } = generateKeyPair();
    const manifest = buildManifest(privateKey);
    const tampered: UpdateManifest = { ...manifest, version: '9.9.9' };
    expect(verifyManifestSignature(tampered, publicKey)).toBe(false);
  });

  it('rejects a validly-formed signature checked against the wrong public key', () => {
    const { privateKey } = generateKeyPair();
    const { publicKey: wrongPublicKey } = generateKeyPair();
    const manifest = buildManifest(privateKey);
    expect(verifyManifestSignature(manifest, wrongPublicKey)).toBe(false);
  });

  it('rejects malformed input without throwing', () => {
    const { publicKey, privateKey } = generateKeyPair();
    const manifest = buildManifest(privateKey);
    const garbage: UpdateManifest = { ...manifest, signature: 'not-base64-signature!!' };
    expect(() => verifyManifestSignature(garbage, publicKey)).not.toThrow();
    expect(verifyManifestSignature(garbage, publicKey)).toBe(false);
  });
});

describe('verifyManifestWithKeys (keyId rotation)', () => {
  const oldKey = generateKeyPair();
  const newKey = generateKeyPair();
  const keys = parseTrustedKeys(`old-1:${oldKey.publicKey}, new-2:${newKey.publicKey}`);

  it('verifies with the key named by keyId, for both old and new keys', () => {
    expect(
      verifyManifestWithKeys(buildManifest(oldKey.privateKey, { keyId: 'old-1' }), keys)
    ).toEqual({ ok: true });
    expect(
      verifyManifestWithKeys(buildManifest(newKey.privateKey, { keyId: 'new-2' }), keys)
    ).toEqual({ ok: true });
  });

  it('rejects an unknown keyId with a readable reason, even if the signature is valid for a trusted key', () => {
    const m = buildManifest(newKey.privateKey, { keyId: 'attacker-9' });
    expect(verifyManifestWithKeys(m, keys)).toEqual({
      ok: false,
      reason: 'manifest signature rejected: unknown keyId "attacker-9"',
    });
  });

  it('does not fall back to another key when keyId names the wrong one', () => {
    const m = buildManifest(newKey.privateKey, { keyId: 'old-1' });
    expect(verifyManifestWithKeys(m, keys)).toEqual({
      ok: false,
      reason: 'manifest signature verification failed',
    });
  });

  it('rejects a manifest with a missing or empty keyId', () => {
    const m = buildManifest(oldKey.privateKey, { keyId: 'old-1' });
    const { keyId: _k, ...noKeyId } = m;
    expect(verifyManifestWithKeys(noKeyId as UpdateManifest, keys)).toMatchObject({ ok: false });
    expect(verifyManifestWithKeys({ ...m, keyId: '' }, keys)).toMatchObject({
      ok: false,
      reason: 'manifest signature rejected: manifest has no keyId',
    });
  });

  it('rejects everything when no valid key is configured, and drops invalid entries', () => {
    const none = parseTrustedKeys('bad:AAAA, ');
    expect(none.size).toBe(0);
    expect(verifyManifestWithKeys(buildManifest(oldKey.privateKey), none)).toEqual({
      ok: false,
      reason: 'no trusted update public key configured',
    });
  });

  it('keeps the legacy bare key working for any keyId', () => {
    const legacy = parseTrustedKeys(oldKey.publicKey);
    expect(
      verifyManifestWithKeys(buildManifest(oldKey.privateKey, { keyId: 'whatever' }), legacy)
    ).toEqual({ ok: true });
  });
});

describe('verifyBundleChecksum', () => {
  it('accepts a bundle whose sha256 matches the manifest', () => {
    const bytes = Buffer.from('bundle contents');
    const sha256 = crypto.createHash('sha256').update(bytes).digest('hex');
    const { privateKey } = generateKeyPair();
    const manifest = buildManifest(privateKey, { bundleSha256: sha256 });
    expect(verifyBundleChecksum(bytes, manifest)).toBe(true);
  });

  it('rejects a bundle whose bytes do not match the manifest checksum', () => {
    const { privateKey } = generateKeyPair();
    const manifest = buildManifest(privateKey, { bundleSha256: 'b'.repeat(64) });
    expect(verifyBundleChecksum(Buffer.from('different contents'), manifest)).toBe(false);
  });
});
