import { createPrivateKey, createPublicKey } from 'crypto';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { assertNoPublicTestTrustRoot, loadConfig } from './index.js';

// The platform kit's licence test vectors are signed with fixed, published seeds, so anyone can
// mint a licence for these public keys. They are public values, not secrets.
// Derived here from the kit's seed pattern (bytes offset..offset+31), not copied from the code
// under test, so the list in config/index.ts is checked against an independent source.
const PKCS8_ED25519_PREFIX = Buffer.from('302e020100300506032b657004220420', 'hex');
function publicKeyOfSeed(offset: number): string {
  const seed = Buffer.from(Array.from({ length: 32 }, (_, i) => i + offset));
  const priv = createPrivateKey({
    key: Buffer.concat([PKCS8_ED25519_PREFIX, seed]),
    format: 'der',
    type: 'pkcs8',
  });
  return createPublicKey(priv).export({ format: 'jwk' }).x as string;
}
const KIT_TEST_KEY = publicKeyOfSeed(0);
const KIT_TEST_KEY_2 = publicKeyOfSeed(32);
// Any other key: stands for a real parent's root.
const REAL_KEY = publicKeyOfSeed(100);

const key = (keyId: string, publicKey: string, activeUntil: string | null = null) => ({
  key_id: keyId,
  public_key: publicKey,
  active_from: '2026-01-01T00:00:00Z',
  active_until: activeUntil,
});
const bare = (...keys: object[]) => JSON.stringify({ issued_at: '2026-12-01T00:00:00Z', keys });
const signed = (...keys: object[]) =>
  JSON.stringify({
    format: 1,
    key_id: 'whoever',
    signature: 'x',
    payload: { type: 'keyset', issued_at: '2026-12-01T00:00:00Z', keys },
  });
const b64 = (text: string) => Buffer.from(text).toString('base64');

const PROD = { NODE_ENV: 'production' };

describe('a public test key as the licence trust root', () => {
  it('is refused in production, naming the variable and never its value', () => {
    const pin = bare(key('test-vector-key', KIT_TEST_KEY));
    let message = '';
    try {
      assertNoPublicTestTrustRoot({ ...PROD, CENTRAL_ADMIN_ROOT_KEYSET: pin });
    } catch (err) {
      message = (err as Error).message;
    }
    expect(message).toMatch(/CENTRAL_ADMIN_ROOT_KEYSET/);
    expect(message).toMatch(/production/);
    expect(message).not.toContain(KIT_TEST_KEY);
    expect(message).not.toContain('test-vector-key');
    expect(message).not.toContain(pin);
  });

  it.each([
    ['a bare set', bare(key('root-1', KIT_TEST_KEY))],
    ['a signed set', signed(key('root-1', KIT_TEST_KEY))],
    ['base64 of a signed set', b64(signed(key('root-1', KIT_TEST_KEY)))],
    ['the second published key', bare(key('root-1', KIT_TEST_KEY_2))],
    ['a published key renamed', bare(key('prod-root', KIT_TEST_KEY))],
    ['a published key id on another key', bare(key('test-vector-key-3', REAL_KEY))],
    [
      'a retired published key next to a real one',
      bare(key('a', REAL_KEY), key('b', KIT_TEST_KEY, '2026-06-01T00:00:00Z')),
    ],
  ])('is refused in production: %s', (_name, pin) => {
    expect(() => assertNoPublicTestTrustRoot({ ...PROD, CENTRAL_ADMIN_ROOT_KEYSET: pin })).toThrow(
      /CENTRAL_ADMIN_ROOT_KEYSET/
    );
  });

  it('is refused when APP_ENV or FISCAL_PRODUCTION marks production, whatever NODE_ENV says', () => {
    const pin = bare(key('root-1', KIT_TEST_KEY));
    expect(() =>
      assertNoPublicTestTrustRoot({ APP_ENV: 'production', CENTRAL_ADMIN_ROOT_KEYSET: pin })
    ).toThrow(/CENTRAL_ADMIN_ROOT_KEYSET/);
    expect(() =>
      assertNoPublicTestTrustRoot({
        NODE_ENV: 'development',
        FISCAL_PRODUCTION: '1',
        CENTRAL_ADMIN_ROOT_KEYSET: pin,
      })
    ).toThrow(/CENTRAL_ADMIN_ROOT_KEYSET/);
  });

  it('stays allowed outside production (tests, NAS staging)', () => {
    const pin = bare(key('test-vector-key', KIT_TEST_KEY));
    for (const env of [{}, { NODE_ENV: 'development' }, { NODE_ENV: 'test' }]) {
      expect(() =>
        assertNoPublicTestTrustRoot({ ...env, CENTRAL_ADMIN_ROOT_KEYSET: pin })
      ).not.toThrow();
    }
  });

  it('does not touch a real production pin, an unset pin or one that is not a key set', () => {
    for (const pin of [
      bare(key('root-1', REAL_KEY)),
      undefined,
      '',
      'not json at all',
      '{"keys":5}',
    ]) {
      expect(() =>
        assertNoPublicTestTrustRoot({ ...PROD, CENTRAL_ADMIN_ROOT_KEYSET: pin })
      ).not.toThrow();
    }
  });
});

describe('loadConfig refuses a public test trust root in production', () => {
  const touched = [
    'NODE_ENV',
    'APP_ENV',
    'FISCAL_PRODUCTION',
    'CENTRAL_ADMIN_ROOT_KEYSET',
    'DATA_DIR',
  ];
  const saved: Record<string, string | undefined> = {};
  const savedCwd = process.cwd();
  let dir: string;

  beforeEach(() => {
    for (const k of touched) {
      saved[k] = process.env[k];
      delete process.env[k];
    }
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gw-trust-'));
    process.chdir(dir);
    process.env.DATA_DIR = path.join(dir, 'data');
  });

  afterEach(() => {
    process.chdir(savedCwd);
    for (const k of touched) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('refuses to start, and starts again once the pin is a real one', () => {
    process.env.NODE_ENV = 'production';
    process.env.CENTRAL_ADMIN_ROOT_KEYSET = b64(bare(key('root-1', KIT_TEST_KEY)));
    expect(() => loadConfig()).toThrow(/CENTRAL_ADMIN_ROOT_KEYSET/);

    process.env.CENTRAL_ADMIN_ROOT_KEYSET = b64(bare(key('root-1', REAL_KEY)));
    expect(() => loadConfig()).not.toThrow();
  });
});
