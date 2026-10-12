#!/usr/bin/env node
/*
 * Creates the NAS staging env file (secrets) once, and only once.
 *
 *   node infrastructure/nas/gen-secrets.js /ci/pos/staging.env
 *
 * Runs inside pos-builder-claude (as claude-ci), so the file lands in
 * /volume1/ci/pos/ owned by claude-ci with mode 600. An existing file is left
 * untouched: regenerating would change the password of a database that already
 * has data and invalidate every issued token and entitlement signature.
 *
 * Nothing is printed except the file path — the values never reach a terminal,
 * a log or git. Values are hex/base64 only, so compose's env-file interpolation
 * (which treats `$` specially) can never mangle them.
 */
'use strict';
const fs = require('fs');
const crypto = require('crypto');

const file = process.argv[2];
if (!file) {
  console.error('usage: gen-secrets.js <env-file>');
  process.exit(2);
}
const hex = (n) => crypto.randomBytes(n).toString('hex');
const b64 = (n) => crypto.randomBytes(n).toString('base64');

// Employee assertions (voids) are signed with a key of their own, separate from the entitlement
// key above, so the licence key can be retired without touching them.
function assertionKeyLines() {
  const pair = crypto.generateKeyPairSync('ed25519');
  return [
    `EMPLOYEE_ASSERTION_PRIVATE_KEY=${pair.privateKey.export({ type: 'pkcs8', format: 'der' }).toString('base64')}`,
    `EMPLOYEE_ASSERTION_PUBLIC_KEY=${pair.publicKey.export({ type: 'spki', format: 'der' }).toString('base64')}`,
    'EMPLOYEE_ASSERTION_KEY_ID=nas-staging-assertion-key-1',
  ];
}

if (fs.existsSync(file)) {
  // An env file from before the assertion key existed gets ONLY that keypair appended: every
  // other value stays, because changing any of them would break data already in the volumes.
  // The pair is all-or-nothing so a private key can never be paired with a stale public one.
  const existing = fs.readFileSync(file, 'utf8');
  if (/^EMPLOYEE_ASSERTION_PRIVATE_KEY=./m.test(existing)) {
    console.log(`secrets: ${file} already exists, left unchanged`);
  } else {
    const kept = existing
      .split('\n')
      .filter((l) => !/^EMPLOYEE_ASSERTION_/.test(l))
      .join('\n')
      .replace(/\n*$/, '\n');
    fs.writeFileSync(file, kept + assertionKeyLines().join('\n') + '\n', { mode: 0o600 });
    console.log(`secrets: added the employee assertion keypair to ${file}`);
  }
  process.exit(0);
}
// Same generator as infrastructure/docker/.env.example documents for the
// entitlement keypair (Ed25519, DER, base64).
const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519');

const lines = [
  '# Ugostiteljski POS NAS staging secrets. Generated once by gen-secrets.js;',
  '# never commit, never copy into an image. Delete only together with the',
  '# claude-pos volumes (a new POSTGRES_PASSWORD cannot open the old database).',
  `POSTGRES_PASSWORD=${hex(24)}`,
  `REDIS_PASSWORD=${hex(24)}`,
  `JWT_SECRET=${b64(48)}`,
  `CENTRAL_JWT_SECRET=${b64(48)}`,
  // Four DIFFERENT proxy identities: reusing one would let a compromised proxy
  // authenticate as another frontend's trust boundary.
  `PROXY_IDENTITY_POS_WEB=${hex(32)}`,
  `PROXY_IDENTITY_KDS_WEB=${hex(32)}`,
  `PROXY_IDENTITY_ADMIN_WEB=${hex(32)}`,
  `PROXY_IDENTITY_CENTRAL_ADMIN_WEB=${hex(32)}`,
  `ENTITLEMENT_PRIVATE_KEY=${privateKey.export({ type: 'pkcs8', format: 'der' }).toString('base64')}`,
  `ENTITLEMENT_KEY_PUBLIC=${publicKey.export({ type: 'spki', format: 'der' }).toString('base64')}`,
  'ENTITLEMENT_KEY_ID=nas-staging-key-1',
  ...assertionKeyLines(),
  `SITE_GATEWAY_ADMIN_TOKEN=${hex(32)}`,
  `INTERNAL_JOB_TOKEN=${hex(32)}`,
  '',
];

// 'wx' refuses to overwrite a file created between the check and the write.
fs.writeFileSync(file, lines.join('\n'), { mode: 0o600, flag: 'wx' });
console.log(`secrets: created ${file} (mode 600)`);
