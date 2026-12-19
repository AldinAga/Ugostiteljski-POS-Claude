#!/usr/bin/env node
/*
 * Creates the NAS staging env file (secrets) once, and only once.
 *
 *   node infrastructure/nas/gen-secrets.js /ci/pos/staging.env
 *
 * Runs inside pos-builder-claude (as claude-ci), so the file lands in
 * /volume1/ci/pos/ owned by claude-ci with mode 600. An existing file is left
 * untouched: regenerating would change the password of a database that already
 * has data and invalidate every issued token.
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

// Employee assertions (voids) are signed with a key of their own.
function assertionKeyLines() {
  const pair = crypto.generateKeyPairSync('ed25519');
  return [
    `EMPLOYEE_ASSERTION_PRIVATE_KEY=${pair.privateKey.export({ type: 'pkcs8', format: 'der' }).toString('base64')}`,
    `EMPLOYEE_ASSERTION_PUBLIC_KEY=${pair.publicKey.export({ type: 'spki', format: 'der' }).toString('base64')}`,
    'EMPLOYEE_ASSERTION_KEY_ID=nas-staging-assertion-key-1',
  ];
}

// Keys the employee PIN lookup digest (employees.pin_lookup). Created once and NEVER changed: a
// new value would orphan every stored digest, and PINs cannot be recovered from their hashes.
const pinLookupKeyLine = () => `PIN_LOOKUP_KEY=${hex(32)}`;

if (fs.existsSync(file)) {
  // An env file from before a key existed gets ONLY that key appended: every other value stays,
  // because changing any of them would break data already in the volumes. The assertion pair is
  // all-or-nothing so a private key can never be paired with a stale public one.
  let existing = fs.readFileSync(file, 'utf8');
  const added = [];
  if (!/^EMPLOYEE_ASSERTION_PRIVATE_KEY=./m.test(existing)) {
    existing = existing
      .split('\n')
      .filter((l) => !/^EMPLOYEE_ASSERTION_/.test(l))
      .join('\n')
      .replace(/\n*$/, '\n');
    existing += assertionKeyLines().join('\n') + '\n';
    added.push('the employee assertion keypair');
  }
  // A key that is already there is never touched; only a missing or too-short line is replaced.
  if (!/^PIN_LOOKUP_KEY=.{32,}/m.test(existing)) {
    existing = existing.replace(/^PIN_LOOKUP_KEY=.*\n?/gm, '').replace(/\n*$/, '\n');
    existing += pinLookupKeyLine() + '\n';
    added.push('the PIN lookup key');
  }
  if (added.length === 0) {
    console.log(`secrets: ${file} already exists, left unchanged`);
  } else {
    // Written beside the original and renamed over it, so a crash mid-write can never leave a
    // truncated staging.env (it holds the database password). chmod after the rename because the
    // mode of writeFileSync only applies when it creates the file.
    const tmp = `${file}.tmp-${process.pid}`;
    fs.writeFileSync(tmp, existing, { mode: 0o600 });
    fs.renameSync(tmp, file);
    fs.chmodSync(file, 0o600);
    console.log(`secrets: added ${added.join(' and ')} to ${file}`);
  }
  process.exit(0);
}
const lines = [
  '# Ugostiteljski POS NAS staging secrets. Generated once by gen-secrets.js;',
  '# never commit, never copy into an image. Delete only together with the',
  '# claude-pos volumes (a new POSTGRES_PASSWORD cannot open the old database).',
  `POSTGRES_PASSWORD=${hex(24)}`,
  `REDIS_PASSWORD=${hex(24)}`,
  `JWT_SECRET=${b64(48)}`,
  // Three DIFFERENT proxy identities: reusing one would let a compromised proxy
  // authenticate as another frontend's trust boundary.
  `PROXY_IDENTITY_POS_WEB=${hex(32)}`,
  `PROXY_IDENTITY_KDS_WEB=${hex(32)}`,
  `PROXY_IDENTITY_ADMIN_WEB=${hex(32)}`,
  ...assertionKeyLines(),
  pinLookupKeyLine(),
  `SITE_GATEWAY_ADMIN_TOKEN=${hex(32)}`,
  `INTERNAL_JOB_TOKEN=${hex(32)}`,
  `DEMO_ADMIN_TOKEN=${hex(32)}`,
  // Deliberately NOT generated: these two tokens are issued by Centralni admin and shown once
  // (README "Prvo podešavanje"). Absent/empty is a supported state -- cloud-api then logs that the
  // parent link is not configured and the deploy skips publishing the manifest, both honestly.
  '# CENTRAL_ADMIN_SERVICE_TOKEN=     (token "hosted_service" from Centralni admin)',
  '# CENTRAL_ADMIN_PUBLISHER_TOKEN=   (token "product_publisher" from Centralni admin)',
  '',
];

// 'wx' refuses to overwrite a file created between the check and the write.
fs.writeFileSync(file, lines.join('\n'), { mode: 0o600, flag: 'wx' });
console.log(`secrets: created ${file} (mode 600)`);
