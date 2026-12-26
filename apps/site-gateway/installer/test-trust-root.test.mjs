import { createPrivateKey, createPublicKey, generateKeyPairSync } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { assertNoPublicTestTrustRoot } from '../src/config/index.ts';
import { readInputs } from './build.mjs';

// The platform kit's licence test vectors are signed with fixed, published seeds. The public keys
// are derived here from that seed pattern (bytes offset..offset+31), not pasted, so the list the
// build and the gateway share is checked against an independent source.
const PKCS8_ED25519_PREFIX = Buffer.from('302e020100300506032b657004220420', 'hex');
function publicKeyOfSeed(offset) {
  const seed = Buffer.from(Array.from({ length: 32 }, (_, i) => i + offset));
  const priv = createPrivateKey({
    key: Buffer.concat([PKCS8_ED25519_PREFIX, seed]),
    format: 'der',
    type: 'pkcs8',
  });
  return createPublicKey(priv).export({ format: 'jwk' }).x;
}
const KIT_TEST_KEY = publicKeyOfSeed(0);
const KIT_TEST_KEY_2 = publicKeyOfSeed(32);
const REAL_KEY = publicKeyOfSeed(100);

const key = (keyId, publicKey) => ({
  key_id: keyId,
  public_key: publicKey,
  active_from: '2026-01-01T00:00:00Z',
  active_until: null,
});
const bare = (...keys) => JSON.stringify({ issued_at: '2026-12-01T00:00:00Z', keys });
const signed = (...keys) =>
  JSON.stringify({
    format: 1,
    key_id: 'whoever',
    signature: 'x',
    payload: { type: 'keyset', issued_at: '2026-12-01T00:00:00Z', keys },
  });
const b64 = (text) => Buffer.from(text).toString('base64');

// A production build also needs a usable update public key (A1); generated, not stored.
const UPDATE_KEY = generateKeyPairSync('ed25519')
  .publicKey.export({ format: 'der', type: 'spki' })
  .toString('base64');
const build = (buildEnv, pin) => ({
  UGPOS_UPDATE_TRUSTED_PUBLIC_KEY: UPDATE_KEY,
  UGPOS_CLOUD_API_URL: 'https://pos.ald1n.com',
  UGPOS_ADMIN_WEB_URL: 'https://pos.ald1n.com',
  UGPOS_BUILD_ENV: buildEnv,
  UGPOS_CENTRAL_ADMIN_URL: 'https://admin.ald1n.com',
  UGPOS_CENTRAL_ADMIN_ROOT_KEYSET: pin,
});

const TEST_PINS = [
  ['a bare set', bare(key('root-1', KIT_TEST_KEY))],
  ['a signed set', signed(key('root-1', KIT_TEST_KEY))],
  ['base64 of a signed set', b64(signed(key('root-1', KIT_TEST_KEY)))],
  ['the second published key', bare(key('root-1', KIT_TEST_KEY_2))],
  ['a published key renamed', bare(key('prod-root', KIT_TEST_KEY))],
  ['a test-vector-key id on another key', bare(key('test-vector-key-3', REAL_KEY))],
  ['a published key next to a real one', bare(key('a', REAL_KEY), key('b', KIT_TEST_KEY))],
  // parseRootKeySet reads the top-level keys of this one and ignores the empty payload.keys.
  [
    'top-level keys beside an empty payload.keys',
    JSON.stringify({
      issued_at: '2026-12-01T00:00:00Z',
      keys: [key('root-1', KIT_TEST_KEY)],
      payload: { keys: [] },
    }),
  ],
  // parseRootKeySet trims after decoding, which drops a BOM.
  ['base64 of a BOM and a set', b64('﻿' + bare(key('root-1', KIT_TEST_KEY)))],
];

describe('an installer build and a public test licence trust root', () => {
  it('stops, naming the variable and never the pin, a key or a key id', () => {
    const pin = bare(key('test-vector-key', KIT_TEST_KEY));
    let message = '';
    try {
      readInputs(build('production', pin));
    } catch (err) {
      message = err.message;
    }
    expect(message).toMatch(/UGPOS_CENTRAL_ADMIN_ROOT_KEYSET/);
    expect(message).not.toContain(pin);
    expect(message).not.toContain(KIT_TEST_KEY);
    expect(message).not.toContain('test-vector-key');
  });

  it.each(TEST_PINS)('stops for %s', (_name, pin) => {
    expect(() => readInputs(build('production', pin))).toThrow(/UGPOS_CENTRAL_ADMIN_ROOT_KEYSET/);
  });

  it('builds with a real pin and writes it into the defaults', () => {
    const inputs = readInputs(build('production', bare(key('root-1', REAL_KEY))));
    expect(inputs.defaults.CENTRAL_ADMIN_ROOT_KEYSET).toBe(b64(bare(key('root-1', REAL_KEY))));
  });

  // configure.js writes NODE_ENV=production into every installed .env, so a gateway installed from a
  // staging build would refuse to start with such a pin: the build says so first, in every build.
  it.each(TEST_PINS)('stops a staging build as well: %s', (_name, pin) => {
    expect(() => readInputs(build('staging', pin))).toThrow(/UGPOS_CENTRAL_ADMIN_ROOT_KEYSET/);
  });

  it('keeps a staging build with a real pin working', () => {
    const pin = bare(key('root-1', REAL_KEY));
    expect(readInputs(build('staging', pin)).defaults.CENTRAL_ADMIN_ROOT_KEYSET).toBe(b64(pin));
  });
  it('gives the same verdict as the gateway start-up guard on every pin above', () => {
    for (const [, pin] of [...TEST_PINS, ['real', bare(key('root-1', REAL_KEY))]]) {
      const buildRefuses = (() => {
        try {
          readInputs(build('production', pin));
          return false;
        } catch {
          return true;
        }
      })();
      const gatewayRefuses = (() => {
        try {
          assertNoPublicTestTrustRoot({ NODE_ENV: 'production', CENTRAL_ADMIN_ROOT_KEYSET: pin });
          return false;
        } catch {
          return true;
        }
      })();
      expect(buildRefuses).toBe(gatewayRefuses);
    }
  });
});
