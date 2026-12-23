import { createPrivateKey, createPublicKey } from 'crypto';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { signKeySet } from '@platform/licensing';
import { loadRootKeySet, parseRootKeySet } from '../licensing/licence-manager.js';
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

  it('does not touch a real production pin or an unset one', () => {
    for (const pin of [bare(key('root-1', REAL_KEY)), undefined, '', '  \n']) {
      expect(() =>
        assertNoPublicTestTrustRoot({ ...PROD, CENTRAL_ADMIN_ROOT_KEYSET: pin })
      ).not.toThrow();
    }
  });

  it('does not stop the start on a pin the verifier cannot read: it stays locked, as before', () => {
    for (const pin of ['qq-secret-looking-garbage', '{"keys":5}', '[]', '{"issued_at"']) {
      expect(() =>
        assertNoPublicTestTrustRoot({ ...PROD, CENTRAL_ADMIN_ROOT_KEYSET: pin })
      ).not.toThrow();
      // What the manager does with it: no verifier, a reason naming the variable.
      const loaded = loadRootKeySet(pin);
      expect(loaded.keySet).toBeNull();
      expect(loaded.error).toMatch(/CENTRAL_ADMIN_ROOT_KEYSET/);
    }
  });
});
// The check must agree with the parser that builds the verifier. Every pin below goes through the
// real parseRootKeySet (the gateway's own path, licence-manager.ts); the verdict of the check is
// compared with what that parser extracts, not with what the check itself thinks a pin looks like.
describe('the check agrees with parseRootKeySet', () => {
  const NOW = new Date('2026-12-22T10:00:00Z');
  const pemOfSeed = (offset: number): string =>
    createPrivateKey({
      key: Buffer.concat([
        PKCS8_ED25519_PREFIX,
        Buffer.from(Array.from({ length: 32 }, (_, i) => i + offset)),
      ]),
      format: 'der',
      type: 'pkcs8',
    })
      .export({ type: 'pkcs8', format: 'pem' })
      .toString();
  const realSigned = (offset: number, publicKey: string) =>
    JSON.stringify(
      signKeySet(
        {
          type: 'keyset',
          issued_at: '2026-12-01T00:00:00Z',
          keys: [key('root-1', publicKey)],
        } as never,
        { keyId: 'root-1', privateKeyPem: pemOfSeed(offset) }
      )
    );
  const BOM = '﻿';
  const wrapped = (text: string) => (b64(text).match(/.{1,20}/g) ?? []).join('\r\n  ');

  const testKeyed = bare(key('root-1', KIT_TEST_KEY));
  const realKeyed = bare(key('root-1', REAL_KEY));
  const TABLE: Array<[string, string]> = [
    // The pin carries a published key in a shape parseRootKeySet accepts.
    ['bare set', testKeyed],
    [
      'top-level keys with an empty payload.keys beside them',
      JSON.stringify({
        issued_at: '2026-12-01T00:00:00Z',
        keys: [key('root-1', KIT_TEST_KEY)],
        payload: { keys: [] },
      }),
    ],
    ['signed set, signed with the published seed', realSigned(0, KIT_TEST_KEY)],
    ['second published key, signed', realSigned(32, KIT_TEST_KEY_2)],
    ['base64 of a bare set', b64(testKeyed)],
    ['base64 of a signed set', b64(realSigned(0, KIT_TEST_KEY))],
    ['base64 of BOM and a bare set', b64(BOM + testKeyed)],
    ['base64 of BOM and a signed set', b64(BOM + realSigned(0, KIT_TEST_KEY))],
    ['base64 with spaces and line breaks', wrapped(testKeyed)],
    ['base64 of a set with leading white space', b64('  \n' + testKeyed)],
    ['JSON behind a BOM', BOM + testKeyed],
    // A real pin, in every shape and encoding parseRootKeySet accepts, must keep working.
    ['real bare set', realKeyed],
    ['real signed set', realSigned(100, REAL_KEY)],
    ['real base64', b64(realKeyed)],
    ['real base64 with BOM', b64(BOM + realKeyed)],
    ['real base64 with line breaks', wrapped(realKeyed)],
    ['real signed set, base64', b64(realSigned(100, REAL_KEY))],
    // Not a pin parseRootKeySet can read at all.
    ['text', 'not json at all'],
    ['truncated JSON', '{"issued_at":"2026-12-01T00:00:00Z","keys":['],
    ['characters outside base64', '!!!%%%***'],
    ['a bare array', JSON.stringify([key('root-1', KIT_TEST_KEY)])],
    ['keys without issued_at', JSON.stringify({ keys: [key('root-1', KIT_TEST_KEY)] })],
    ['keys that are not a list', '{"keys":5}'],
    [
      'payload.keys only, no type keyset',
      JSON.stringify({ payload: { keys: [key('root-1', KIT_TEST_KEY)] } }),
    ],
  ];

  const verdicts = TABLE.map(([name, pin]) => {
    let extracted: string[] | null = null;
    try {
      extracted = parseRootKeySet(pin, NOW)?.keys.map((k) => k.public_key) ?? null;
    } catch {
      extracted = null;
    }
    const guard = (() => {
      try {
        assertNoPublicTestTrustRoot({ ...PROD, CENTRAL_ADMIN_ROOT_KEYSET: pin });
        return 'allows' as const;
      } catch {
        return 'refuses' as const;
      }
    })();
    return { name, extracted, guard };
  });

  // Unreadable pins that still carry a published key in a key array: refused whatever else is wrong.
  const UNREADABLE_BUT_PUBLISHED = new Set([
    'keys without issued_at',
    'payload.keys only, no type keyset',
  ]);

  it.each(verdicts.map((v) => [v.name, v] as const))('%s', (name, v) => {
    if (v.extracted === null) {
      if (UNREADABLE_BUT_PUBLISHED.has(name)) {
        expect(v.guard).toBe('refuses');
      } else {
        // The start goes on, and the verifier holds the gateway locked (root_keyset_invalid).
        expect(v.guard).toBe('allows');
        const pin = TABLE.find(([n]) => n === name)![1];
        const loaded = loadRootKeySet(pin, NOW);
        expect(loaded.keySet).toBeNull();
        expect(loaded.error).toMatch(/CENTRAL_ADMIN_ROOT_KEYSET/);
      }
    } else if (v.extracted.some((k) => k === KIT_TEST_KEY || k === KIT_TEST_KEY_2)) {
      expect(v.guard).toBe('refuses');
    } else {
      expect(v.guard).toBe('allows');
    }
  });
  it('the table holds all three kinds, so none of the branches above is empty', () => {
    const published = (v: (typeof verdicts)[number]) =>
      v.extracted?.some((k) => k === KIT_TEST_KEY || k === KIT_TEST_KEY_2) === true;
    expect(verdicts.filter(published).length).toBeGreaterThanOrEqual(8);
    expect(
      verdicts.filter((v) => v.extracted !== null && !published(v)).length
    ).toBeGreaterThanOrEqual(5);
    expect(verdicts.filter((v) => v.extracted === null).length).toBeGreaterThanOrEqual(6);
  });

  it('also refuses a published key in the array parseRootKeySet does not pick', () => {
    const pin = JSON.stringify({
      issued_at: '2026-12-01T00:00:00Z',
      keys: [key('root-1', KIT_TEST_KEY)],
      payload: { type: 'keyset', keys: [key('root-1', REAL_KEY)] },
    });
    expect(() => assertNoPublicTestTrustRoot({ ...PROD, CENTRAL_ADMIN_ROOT_KEYSET: pin })).toThrow(
      /CENTRAL_ADMIN_ROOT_KEYSET/
    );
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

  it('refuses a published key behind a BOM, and still starts on a pin it cannot read', () => {
    process.env.NODE_ENV = 'production';
    process.env.CENTRAL_ADMIN_ROOT_KEYSET = b64('\uFEFF' + bare(key('root-1', KIT_TEST_KEY)));
    expect(() => loadConfig()).toThrow(/CENTRAL_ADMIN_ROOT_KEYSET/);

    process.env.CENTRAL_ADMIN_ROOT_KEYSET = 'not a key set';
    expect(() => loadConfig()).not.toThrow();
  });
});
