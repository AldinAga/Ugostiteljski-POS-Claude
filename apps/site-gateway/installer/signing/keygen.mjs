#!/usr/bin/env node
// Generates an Ed25519 update-signing key pair for the Site Gateway.
// The private key is written encrypted (PKCS8 PEM, AES-256-CBC with a passphrase) to a folder the
// owner chooses, never inside a git repository. The public half is printed as
// "keyId:base64Spki", ready for UPDATE_TRUSTED_PUBLIC_KEY / UGPOS_UPDATE_TRUSTED_PUBLIC_KEY.
// Run again with another --key-id to create the second key for a rotation.
import { generateKeyPairSync } from 'node:crypto';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';

export const MIN_PASSPHRASE_LENGTH = 12;
const KEY_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

/** Throws when `path` (or any parent) holds a .git entry: a key must never be able to reach a commit. */
export function assertOutsideGitRepo(path) {
  let dir = resolve(path);
  for (;;) {
    if (existsSync(join(dir, '.git'))) {
      throw new Error(
        `Putanja ${path} je unutar git repozitorijuma (${dir}). Privatni kljuc ne sme u repo; izaberi folder van njega.`
      );
    }
    const parent = dirname(dir);
    if (parent === dir) return;
    dir = parent;
  }
}

export function defaultKeyDir() {
  return join(homedir(), 'ugpos-signing-keys');
}

/**
 * Creates <keyDir>/<keyId>.key.pem (encrypted) and <keyDir>/<keyId>.pub.
 * Refuses to overwrite and returns the trust line.
 */
export function generateSigningKey({ keyDir, keyId, passphrase }) {
  if (!KEY_ID_RE.test(keyId ?? '')) throw new Error('keyId: slova, cifre, . _ - (npr. rel-2026-1)');
  if (typeof passphrase !== 'string' || passphrase.length < MIN_PASSPHRASE_LENGTH) {
    throw new Error(`Lozinka mora imati bar ${MIN_PASSPHRASE_LENGTH} znakova.`);
  }
  assertOutsideGitRepo(keyDir);
  const keyPath = join(keyDir, `${keyId}.key.pem`);
  const pubPath = join(keyDir, `${keyId}.pub`);
  if (existsSync(keyPath) || existsSync(pubPath)) {
    throw new Error(`Kljuc ${keyId} vec postoji u ${keyDir}; ne prepisujem ga. Izaberi drugi --key-id.`);
  }
  mkdirSync(keyDir, { recursive: true });
  const { publicKey, privateKey } = generateKeyPairSync('ed25519', {
    publicKeyEncoding: { type: 'spki', format: 'der' },
    // Node writes PBES2 (PBKDF2-HMAC-SHA256) for this cipher; openssl reads the file as well.
    privateKeyEncoding: { type: 'pkcs8', format: 'pem', cipher: 'aes-256-cbc', passphrase },
  });
  const trustLine = `${keyId}:${publicKey.toString('base64')}`;
  // 'wx' fails if the file appeared since the check above; mode 0600 is honoured on POSIX only.
  writeFileSync(keyPath, privateKey, { flag: 'wx', mode: 0o600 });
  writeFileSync(pubPath, `${trustLine}\n`, { flag: 'wx' });
  return { keyPath, pubPath, trustLine };
}

// â”€â”€â”€ CLI â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€

function arg(name) {
  const i = process.argv.indexOf(name);
  return i === -1 ? undefined : process.argv[i + 1];
}

export function ask(question, { hidden = false } = {}) {
  return new Promise((res) => {
    const rl = createInterface({ input: process.stdin, output: process.stdout, terminal: true });
    if (hidden) {
      rl._writeToOutput = (s) => {
        if (s.includes(question)) process.stdout.write(s);
      };
    }
    rl.question(question, (answer) => {
      rl.close();
      if (hidden) process.stdout.write('\n');
      res(answer);
    });
  });
}

async function main() {
  const keyId = arg('--key-id') ?? `rel-${new Date().getFullYear()}-1`;
  const keyDir = resolve(arg('--out') ?? defaultKeyDir());
  let passphrase = process.env.UGPOS_SIGN_PASSPHRASE;
  if (!passphrase) {
    passphrase = await ask('Lozinka za privatni kljuc (min 12 znakova): ', { hidden: true });
    if (passphrase !== (await ask('Ponovi lozinku: ', { hidden: true }))) {
      throw new Error('Lozinke se ne poklapaju.');
    }
  }
  const { keyPath, trustLine } = generateSigningKey({ keyDir, keyId, passphrase });
  console.log(`\nPrivatni kljuc (sifrovan): ${keyPath}`);
  console.log('\nJavni kljuc, za UPDATE_TRUSTED_PUBLIC_KEY / UGPOS_UPDATE_TRUSTED_PUBLIC_KEY:');
  console.log(`\n  ${trustLine}\n`);
  console.log('REZERVNA KOPIJA JE OBAVEZNA. Bez kljuca nema novih auto-azuriranja.');
  console.log(`  1. Kopiraj ${keyPath} na USB ili drugi offline nosac.`);
  console.log('  2. Drugu kopiju stavi na drugo fizicko mesto.');
  console.log('  3. Lozinku cuvaj odvojeno od fajla (menadzer lozinki ili papir u sefu).');
  const answer = await ask('\nUpisi KOPIJA kad si napravio offline kopiju: ');
  if (answer.trim().toUpperCase() !== 'KOPIJA') {
    console.error('\nKopija nije potvrdjena. Kljuc je kreiran, ali NE koristi ga za izdanje dok ne napravis kopiju.');
    process.exitCode = 2;
    return;
  }
  console.log('Potvrdjeno. Dalje: docs/runbooks/gateway-update-signing.md');
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((err) => {
    console.error(`GRESKA: ${err.message}`);
    process.exit(1);
  });
}
