#!/usr/bin/env node
// Signs the release produced by `node installer/build.mjs --update-zip` on the OWNER'S machine.
// Reads out/update/manifest.unsigned.json and bundle-<version>.zip, checks that they agree,
// signs the manifest exactly the way src/update/update-manifest.ts verifies it, and writes
// <out>/<channel>/site-gateway/<version>/{bundle-<version>.zip,manifest.json}.
import {
  createHash,
  createPrivateKey,
  createPublicKey,
  sign as edSign,
  verify as edVerify,
} from 'node:crypto';
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ask, assertOutsideGitRepo } from './keygen.mjs';

export const CHANNELS = ['internal', 'pilot', 'stable'];
const VERSION_RE = /^\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?$/;

/**
 * Must stay byte-identical to canonicalize() in src/update/update-manifest.ts (recursive sorted
 * keys). signing.test.mjs compares the two on fixtures, so drift fails a test.
 */
export function canonicalize(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return '[' + value.map((v) => canonicalize(v)).join(',') + ']';
  return (
    '{' +
    Object.keys(value)
      .sort()
      .map((k) => JSON.stringify(k) + ':' + canonicalize(value[k]))
      .join(',') +
    '}'
  );
}

/**
 * Pure part: builds and signs the manifest. Throws on any disagreement between the unsigned
 * manifest and the zip bytes, so a swapped or truncated zip is never signed.
 */
export function signManifest({
  unsigned,
  zipBytes,
  bundleUrl,
  channel,
  publishedAt,
  keyId,
  privateKey,
}) {
  if (!CHANNELS.includes(channel)) throw new Error(`channel mora biti jedan od: ${CHANNELS.join(', ')}`);
  if (!VERSION_RE.test(unsigned?.version ?? '')) throw new Error('manifest.unsigned.json: neispravna version');
  if (!keyId) throw new Error('keyId je obavezan');
  let url;
  try {
    url = new URL(bundleUrl);
  } catch {
    throw new Error('--bundle-url nije ispravan URL');
  }
  if (url.protocol !== 'https:') throw new Error('--bundle-url mora biti https');
  const sha = createHash('sha256').update(zipBytes).digest('hex');
  if (sha !== unsigned.bundleSha256) {
    throw new Error(`sha256 zipa (${sha}) se ne poklapa sa manifestom (${unsigned.bundleSha256})`);
  }
  if (zipBytes.length !== unsigned.bundleBytes) {
    throw new Error(`velicina zipa (${zipBytes.length}) se ne poklapa sa manifestom (${unsigned.bundleBytes})`);
  }
  const payload = {
    version: unsigned.version,
    channel,
    bundleUrl,
    bundleSha256: sha,
    bundleBytes: zipBytes.length,
    ...(unsigned.nodeAbi === undefined ? {} : { nodeAbi: unsigned.nodeAbi }),
    publishedAt,
    keyId,
  };
  const canonical = Buffer.from(canonicalize(payload), 'utf8');
  const signature = edSign(null, canonical, privateKey);
  // Self-check against the key's own public half before anything reaches disk.
  if (!edVerify(null, canonical, createPublicKey(privateKey), signature)) {
    throw new Error('interna provera potpisa nije prosla');
  }
  return { ...payload, signature: signature.toString('base64') };
}

export function loadPrivateKey(keyPath, passphrase) {
  assertOutsideGitRepo(keyPath);
  try {
    return createPrivateKey({ key: readFileSync(keyPath), format: 'pem', passphrase });
  } catch {
    throw new Error('Privatni kljuc se ne moze otvoriti: pogresna lozinka ili ostecen fajl.');
  }
}

/** Impure part: reads the build output, signs, and publishes into the UPDATES_DIR layout. */
export function signRelease({
  unsignedDir,
  outDir,
  keyPath,
  passphrase,
  keyId,
  channel,
  bundleUrl,
  publishedAt = new Date().toISOString(),
  force = false,
}) {
  const unsigned = JSON.parse(readFileSync(join(unsignedDir, 'manifest.unsigned.json'), 'utf8'));
  const zipName = `bundle-${unsigned.version}.zip`;
  const zipBytes = readFileSync(join(unsignedDir, zipName));
  const privateKey = loadPrivateKey(keyPath, passphrase);
  const manifest = signManifest({ unsigned, zipBytes, bundleUrl, channel, publishedAt, keyId, privateKey });

  const dest = join(outDir, channel, 'site-gateway', manifest.version);
  const manifestPath = join(dest, 'manifest.json');
  if (existsSync(manifestPath) && !force) {
    throw new Error(`${manifestPath} vec postoji. Verzija se ne objavljuje dvaput; koristi --force samo svesno.`);
  }
  mkdirSync(dest, { recursive: true });
  copyFileSync(join(unsignedDir, zipName), join(dest, zipName));
  // Manifest last and via rename, so a half-copied release is never advertised.
  const tmp = join(dest, 'manifest.json.tmp');
  try {
    writeFileSync(tmp, `${JSON.stringify(manifest, null, 2)}\n`);
    renameSync(tmp, manifestPath);
  } finally {
    rmSync(tmp, { force: true });
  }
  return { manifestPath, zipPath: join(dest, zipName), manifest };
}

// ─── CLI ────────────────────────────────────────────────────────────────────

function arg(name) {
  const i = process.argv.indexOf(name);
  return i === -1 ? undefined : process.argv[i + 1];
}

async function main() {
  const keyPath = arg('--key');
  const channel = arg('--channel');
  const bundleUrl = arg('--bundle-url');
  const outDir = arg('--out');
  if (!keyPath || !channel || !bundleUrl || !outDir) {
    throw new Error(
      'Upotreba: node installer/signing/sign-manifest.mjs --key <rel-X.key.pem> --channel <internal|pilot|stable> ' +
        '--bundle-url <https://...> --out <UPDATES_DIR> [--unsigned-dir installer/out/update] [--key-id <id>] [--force]'
    );
  }
  const keyId = arg('--key-id') ?? resolve(keyPath).split(/[\\/]/).pop().replace(/\.key\.pem$/, '');
  const passphrase =
    process.env.UGPOS_SIGN_PASSPHRASE ?? (await ask('Lozinka privatnog kljuca: ', { hidden: true }));
  const { manifestPath, manifest } = signRelease({
    unsignedDir: resolve(arg('--unsigned-dir') ?? 'installer/out/update'),
    outDir: resolve(outDir),
    keyPath: resolve(keyPath),
    passphrase,
    keyId,
    channel,
    bundleUrl,
    force: process.argv.includes('--force'),
  });
  console.log(`Potpisano: ${manifest.version} (${channel}, kljuc ${keyId})`);
  console.log(`Manifest: ${manifestPath}`);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((err) => {
    console.error(`GRESKA: ${err.message}`);
    process.exit(1);
  });
}
