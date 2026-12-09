import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  canonicalize as gatewayCanonicalize,
  parseTrustedKeys,
  verifyBundleChecksum,
  verifyManifestWithKeys,
} from '../../src/update/update-manifest.ts';
import { generateSigningKey } from './keygen.mjs';
import { canonicalize, loadPrivateKey, signRelease } from './sign-manifest.mjs';

const PASS = 'correct horse battery staple';
const dirs = [];
function tempDir() {
  const dir = mkdtempSync(join(tmpdir(), 'gw-sign-'));
  dirs.push(dir);
  return dir;
}
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

/** A fake build output (zip bytes need not be a real zip: the signer only hashes them). */
function fixture(version = '1.2.3') {
  const root = tempDir();
  const unsignedDir = join(root, 'update');
  mkdirSync(unsignedDir);
  const zip = Buffer.from(`PK-fake-bundle-${version}`);
  writeFileSync(join(unsignedDir, `bundle-${version}.zip`), zip);
  writeFileSync(
    join(unsignedDir, 'manifest.unsigned.json'),
    JSON.stringify({
      unsigned: true,
      version,
      bundleSha256: createHash('sha256').update(zip).digest('hex'),
      bundleBytes: zip.length,
      nodeAbi: '127',
    })
  );
  const keyDir = join(root, 'keys');
  const { keyPath, trustLine } = generateSigningKey({ keyDir, keyId: 'rel-test-1', passphrase: PASS });
  return {
    root,
    unsignedDir,
    keyPath,
    trustLine,
    zip,
    outDir: join(root, 'updates'),
    args: {
      unsignedDir,
      outDir: join(root, 'updates'),
      keyPath,
      passphrase: PASS,
      keyId: 'rel-test-1',
      channel: 'pilot',
      bundleUrl: `https://api.example.com/updates/pilot/site-gateway/${version}/bundle-${version}.zip`,
      publishedAt: '2026-12-09T10:00:00.000Z',
    },
  };
}

const read = (path) => JSON.parse(readFileSync(path, 'utf8'));

describe('sign-manifest', () => {
  it('produces a manifest the gateway verifier accepts, laid out for UPDATES_DIR', () => {
    const f = fixture();
    const { manifestPath, zipPath, manifest } = signRelease(f.args);
    expect(manifestPath).toBe(join(f.outDir, 'pilot', 'site-gateway', '1.2.3', 'manifest.json'));
    expect(existsSync(zipPath)).toBe(true);
    const onDisk = read(manifestPath);
    expect(onDisk).toEqual(manifest);
    expect(onDisk.unsigned).toBeUndefined();
    // Every field the gateway relies on must be inside the signed payload, not merely present.
    expect(onDisk).toMatchObject({
      version: '1.2.3',
      channel: 'pilot',
      bundleUrl: f.args.bundleUrl,
      bundleSha256: createHash('sha256').update(f.zip).digest('hex'),
      bundleBytes: f.zip.length,
      nodeAbi: '127',
      publishedAt: '2026-12-09T10:00:00.000Z',
      keyId: 'rel-test-1',
    });
    expect(verifyManifestWithKeys(onDisk, parseTrustedKeys(f.trustLine))).toEqual({ ok: true });
    expect(verifyBundleChecksum(readFileSync(zipPath), onDisk)).toBe(true);
  });

  it('a manifest field changed after signing fails the gateway verifier', () => {
    const f = fixture();
    const { manifest } = signRelease(f.args);
    const keys = parseTrustedKeys(f.trustLine);
    for (const tampered of [
      { ...manifest, bundleUrl: 'https://evil.example.com/b.zip' },
      { ...manifest, bundleBytes: manifest.bundleBytes + 1 },
      { ...manifest, version: '9.9.9' },
      { ...manifest, keyId: 'other' },
    ]) {
      expect(verifyManifestWithKeys(tampered, keys).ok).toBe(false);
    }
  });

  it('refuses to sign when the zip differs from the unsigned manifest', () => {
    const f = fixture();
    const zipPath = join(f.unsignedDir, 'bundle-1.2.3.zip');
    const bytes = Buffer.from(f.zip);
    bytes[bytes.length - 1] ^= 1; // one flipped bit, same length
    writeFileSync(zipPath, bytes);
    expect(() => signRelease(f.args)).toThrow(/sha256/);
    writeFileSync(zipPath, Buffer.concat([f.zip, Buffer.from('x')]));
    expect(() => signRelease(f.args)).toThrow(/sha256|velicina/);
    expect(existsSync(f.outDir)).toBe(false);
  });

  it('refuses a tampered unsigned manifest (hash edited to match nothing)', () => {
    const f = fixture();
    const p = join(f.unsignedDir, 'manifest.unsigned.json');
    writeFileSync(p, JSON.stringify({ ...read(p), bundleBytes: 3 }));
    expect(() => signRelease(f.args)).toThrow(/velicina/);
  });

  it('refuses non-https bundle URL and unknown channel', () => {
    const f = fixture();
    expect(() => signRelease({ ...f.args, bundleUrl: 'http://x.example.com/b.zip' })).toThrow(/https/);
    expect(() => signRelease({ ...f.args, channel: 'beta' })).toThrow(/channel/);
  });

  it('does not overwrite an existing version without force', () => {
    const f = fixture();
    signRelease(f.args);
    expect(() => signRelease(f.args)).toThrow(/vec postoji/);
    expect(() => signRelease({ ...f.args, force: true })).not.toThrow();
  });

  it('wrong passphrase fails and writes nothing', () => {
    const f = fixture();
    expect(() => signRelease({ ...f.args, passphrase: 'not the passphrase!!' })).toThrow(/lozinka/);
    expect(existsSync(f.outDir)).toBe(false);
  });
});

describe('key handling', () => {
  it('stores the private key encrypted and the trust line is parseable', () => {
    const f = fixture();
    expect(readFileSync(f.keyPath, 'utf8')).toMatch(/BEGIN ENCRYPTED PRIVATE KEY/);
    expect(parseTrustedKeys(f.trustLine).has('rel-test-1')).toBe(true);
  });

  it('refuses a key folder inside a git repository, for generation and for signing', () => {
    const repo = tempDir();
    mkdirSync(join(repo, '.git'));
    expect(() =>
      generateSigningKey({ keyDir: join(repo, 'secrets'), keyId: 'rel-x', passphrase: PASS })
    ).toThrow(/git repozitorijum/);
    expect(existsSync(join(repo, 'secrets'))).toBe(false);
    const f = fixture();
    const inside = join(repo, 'k.key.pem');
    writeFileSync(inside, readFileSync(f.keyPath));
    expect(() => loadPrivateKey(inside, PASS)).toThrow(/git repozitorijum/);
  });

  it('refuses a short passphrase and an existing keyId', () => {
    const f = fixture();
    expect(() => generateSigningKey({ keyDir: join(f.root, 'k2'), keyId: 'a', passphrase: 'short' })).toThrow(
      /Lozinka/
    );
    expect(() =>
      generateSigningKey({ keyDir: join(f.root, 'keys'), keyId: 'rel-test-1', passphrase: PASS })
    ).toThrow(/vec postoji/);
  });

  it('a second keyId is generated for rotation and both verify', () => {
    const f = fixture();
    const second = generateSigningKey({ keyDir: join(f.root, 'keys'), keyId: 'rel-test-2', passphrase: PASS });
    const keys = parseTrustedKeys(`${f.trustLine} ${second.trustLine}`);
    expect(keys.size).toBe(2);
    const { manifest } = signRelease({ ...f.args, keyPath: second.keyPath, keyId: 'rel-test-2' });
    expect(verifyManifestWithKeys(manifest, keys)).toEqual({ ok: true });
    expect(verifyManifestWithKeys(manifest, parseTrustedKeys(f.trustLine)).ok).toBe(false);
  });
});

describe('canonical payload parity with the gateway', () => {
  it('matches src/update/update-manifest.ts canonicalize on representative values', () => {
    const samples = [
      { b: 1, a: { z: [3, { y: null, x: 'é"\\' }], c: true }, n: 12.5 },
      { version: '1.0.0', bundleBytes: 7, nodeAbi: '127', keyId: 'k' },
      [],
      'str',
      null,
    ];
    for (const s of samples) expect(canonicalize(s)).toBe(gatewayCanonicalize(s));
  });
});
