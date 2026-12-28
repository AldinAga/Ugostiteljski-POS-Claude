// Builds UgostiteljskiPOS-Gateway-Setup.exe: stages the gateway with its own Node runtime, the
// service host and the pre-flight checks under installer/out/stage, proves the bundled node.exe
// loads the staged native addon, then compiles installer/gateway.iss with Inno Setup.
// Mirrors infrastructure/docker/Dockerfile.site-gateway. Every failing step exits 1 with its name.
// A production build (UGPOS_BUILD_ENV=production) stops without the Central admin address, its root
// key set and the update public key; only the Setup.exe signature stays a warning until a
// certificate exists.
//
//   UGPOS_CLOUD_API_URL=... UGPOS_ADMIN_WEB_URL=... node installer/build.mjs
import { spawnSync } from 'node:child_process';
import { createHash, createPublicKey } from 'node:crypto';
import {
  copyFileSync,
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { builtinModules, createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { basename, dirname, join, relative, resolve, sep, win32 } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import AdmZip from 'adm-zip';
// The address rules are shared with configure.js and Setup: one plain-JS file, so this build runs on
// Node 20 without type stripping (a test asserts the import chain holds no .ts).
import { checkCentralAdminUrl, parseBuildEnv } from '../src/installer/central-admin-url.js';
import { holdsPublicTestKey, pinText } from '../src/installer/test-trust-root.js';

const SERVICE_EXE = 'UgostiteljskiPOS-Gateway.exe';

/** Paths relative to stage/app that the wizard (Task 6) installs or executes. */
export const REQUIRED_STAGE_FILES = [
  'package.json',
  'installer-defaults.json',
  'dist/boot.js',
  'dist/main.js',
  'dist/database/schema.sql',
  'dist/installer/configure.js',
  'node_modules/better-sqlite3/build/Release/better_sqlite3.node',
  'web/pos/index.html',
  'web/kds/index.html',
  '../node/node.exe',
  `../service/${SERVICE_EXE}`,
  '../preflight/package.json',
  '../preflight/installer/preflight.js',
  '../preflight/installer/constants.js',
  '../preflight/components/lan-urls.js',
  // Setup checks the address with these, before it stops the service or copies anything.
  '../preflight/installer/central-admin-url.js',
  '../preflight/installer/check-central-admin-url.js',
  '../preflight/installer-defaults.json',
];

/** Files copied from dist into the pre-flight folder (the last two are the address check). */
export const PREFLIGHT_DIST_FILES = [
  'installer/preflight.js',
  'installer/constants.js',
  'components/lan-urls.js',
  'installer/central-admin-url.js',
  'installer/check-central-admin-url.js',
];

/** The key set of admin.ald1n.com (its GET /v1/keys): a public value, read as the text the gateway pins. */
export const PRODUCTION_ROOT_KEYSET = readFileSync(
  new URL('./production-root-keyset.json', import.meta.url),
  'utf8'
).trim();

function httpUrl(env, name) {
  const value = env[name]?.trim();
  if (!value) throw new Error(`${name} is required`);
  let url;
  try {
    url = new URL(value);
  } catch {
    throw new Error(`${name} is not a URL: ${value}`);
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:')
    throw new Error(`${name} must be http(s): ${value}`);
  return value.replace(/\/+$/, '');
}

// The rule of the licensing package (its parseUtc), not a looser one: at most 3 decimals on the second,
// and a date that exists (2026-02-30 is refused, not rolled to 1 March). The gateway applies the same
// rule in licensing/licence-manager.ts (packageUtc), so a pin passes here only if the till will take it.
const ISO_UTC = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/;
const isIsoUtc = (v) => {
  if (typeof v !== 'string' || !ISO_UTC.test(v)) return false;
  const ms = Date.parse(v);
  return !Number.isNaN(ms) && new Date(ms).toISOString().slice(0, 19) === v.slice(0, 19);
};

/**
 * The structural checks of parseRootKeySet (licensing/licence-manager.ts) on a decoded pin, so a pin
 * the gateway would refuse stops the build instead of the till. Same two shapes: a signed set reads
 * payload.issued_at and payload.keys, a bare one the top level. Not checked here: the signature (it
 * needs the SDK) and "issued_at more than 24 h ahead" (that depends on the clock of the day).
 * @returns {string | null} what is wrong, never a key or key id, or null
 */
export function keySetProblem(set) {
  const signed = set?.payload?.type === 'keyset';
  const source = signed ? set.payload : set;
  if (typeof source?.issued_at !== 'string' || !Array.isArray(source?.keys))
    return 'it has no issued_at and keys';
  if (!isIsoUtc(source.issued_at)) return 'issued_at is not an ISO UTC time';
  if (source.keys.length === 0) return 'it has no keys';
  const ids = new Set();
  for (const k of source.keys) {
    if (typeof k?.key_id !== 'string' || typeof k?.public_key !== 'string')
      return 'a key has no key_id or public_key';
    if (ids.has(k.key_id)) return 'two keys share a key_id';
    ids.add(k.key_id);
    // Canonical base64url of exactly 32 bytes (an Ed25519 public key): 43 characters, no padding. The
    // SDK's fromBase64Url (0.9.2) refuses text that does not re-encode to itself, e.g. a last character
    // whose spare bits are not zero, although Buffer reads it as the same bytes.
    if (!/^[A-Za-z0-9_-]+$/.test(k.public_key)) return 'a public_key is not base64url of 32 bytes';
    const keyBytes = Buffer.from(k.public_key, 'base64url');
    if (keyBytes.length !== 32 || keyBytes.toString('base64url') !== k.public_key)
      return 'a public_key is not canonical base64url of 32 bytes';
    if (!isIsoUtc(k.active_from)) return 'a key has no valid active_from';
    if (k.active_until !== null) {
      if (!isIsoUtc(k.active_until) || Date.parse(k.active_from) > Date.parse(k.active_until))
        return 'a key has an invalid active_until';
    }
  }
  if (!source.keys.some((k) => k.active_until === null))
    return 'no key is open (active_until null)';
  return null;
}

// The key id rule of installer/signing/keygen.mjs (a test keeps the two equal): keygen cannot be
// imported, it is a command-line script.
const UPDATE_KEY_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

/**
 * What the gateway's parseTrustedKeys (update/update-manifest.ts) would do with this value, as a
 * build-time refusal: entries "keyId:base64Spki" (or a bare base64 key), separated by commas or
 * whitespace, each an Ed25519 SPKI key. The gateway silently drops a bad entry; the build refuses
 * the whole value instead, so a typo in a second key cannot ship as "one key fewer".
 * @returns {string | null} what is wrong, never the key itself, or null
 */
export function updateKeyProblem(raw) {
  const text = String(raw ?? '');
  // configure.js refuses a line break in a .env value (envLiteral), and the gateway reads the
  // whole value as one line: a break would pass this build and fail on the till.
  if (/[\r\n]/.test(text)) return 'it contains a line break';
  const entries = text.split(/[\s,]+/).filter(Boolean);
  if (entries.length === 0) return 'it has no key';
  // The gateway keeps one key per id (a Map): a repeated id, or two bare keys, silently loses one.
  const seen = new Set();
  for (const entry of entries) {
    const sep = entry.indexOf(':');
    const keyId = sep === -1 ? '*' : entry.slice(0, sep);
    const keyB64 = sep === -1 ? entry : entry.slice(sep + 1);
    if (sep !== -1 && !UPDATE_KEY_ID_RE.test(keyId))
      return 'a key id is not letters, digits and . _ - (no quotes, no NAME= prefix)';
    if (seen.has(keyId)) return 'two keys share a key id (or there are two bare keys)';
    seen.add(keyId);
    if (!/^[A-Za-z0-9+/]+={0,2}$/.test(keyB64)) return 'an entry is not plain base64';
    try {
      const key = createPublicKey({
        key: Buffer.from(keyB64, 'base64'),
        format: 'der',
        type: 'spki',
      });
      if (key.asymmetricKeyType !== 'ed25519') return 'an entry is not an Ed25519 key';
    } catch {
      return 'an entry is not a base64 SPKI public key';
    }
  }
  return null;
}

// The gateway reads CENTRAL_ADMIN_ROOT_KEYSET as JSON or base64 of it (config/index.ts); the .env
// line must be one line, so JSON is base64-encoded and anything that is neither is refused here.
function rootKeyset(raw) {
  // The very decoding the gateway applies (decodePin): JSON, or base64 of it, standard or URL-safe,
  // with a BOM dropped (PowerShell 5 writes one). What it accepts here, it accepts at start-up.
  const text = pinText(raw);
  let problem;
  try {
    problem = keySetProblem(JSON.parse(text));
  } catch {
    throw new Error('UGPOS_CENTRAL_ADMIN_ROOT_KEYSET is neither JSON nor base64 of JSON');
  }
  // A key set the gateway will accept, not just JSON: `{}`, `null` or a key of the wrong length
  // parse fine and would ship a gateway that locks itself (root_keyset_invalid) on first start.
  if (problem)
    throw new Error(`UGPOS_CENTRAL_ADMIN_ROOT_KEYSET is not a usable key set: ${problem}`);
  // One line of standard base64 into the .env, whatever form the pin came in.
  return Buffer.from(text).toString('base64');
}

/**
 * Build inputs from the environment. `defaults` becomes installer-defaults.json, the values
 * configure.js writes into .env only when the owner has none. CENTRAL_ADMIN_ALLOW_INSECURE is
 * never read, so it can never reach a shipped installer.
 */
export function readInputs(env) {
  const cloudApiUrl = httpUrl(env, 'UGPOS_CLOUD_API_URL');
  const adminWebUrl = httpUrl(env, 'UGPOS_ADMIN_WEB_URL');
  const defaults = { CLOUD_API_URL: cloudApiUrl };
  const missing = [];

  // Never a default: an unset or mistyped UGPOS_BUILD_ENV must not switch the production gate off.
  const rawBuildEnv = env.UGPOS_BUILD_ENV?.trim();
  if (!rawBuildEnv) throw new Error('UGPOS_BUILD_ENV is required: "production" or "staging"');
  let buildEnv;
  try {
    buildEnv = parseBuildEnv(rawBuildEnv);
  } catch {
    throw new Error(`UGPOS_BUILD_ENV must be "production" or "staging": ${rawBuildEnv}`);
  }
  const production = buildEnv === 'production';
  let centralAdminIsDefaultHost = false;

  if (env.UGPOS_CENTRAL_ADMIN_URL?.trim()) {
    const checked = checkCentralAdminUrl(env.UGPOS_CENTRAL_ADMIN_URL, buildEnv);
    if (!checked.ok)
      throw new Error(`UGPOS_CENTRAL_ADMIN_URL ${checked.problem}: ${env.UGPOS_CENTRAL_ADMIN_URL}`);
    defaults.CENTRAL_ADMIN_URL = checked.url;
    centralAdminIsDefaultHost = !checked.foreign;
  } else if (production) {
    throw new Error('UGPOS_CENTRAL_ADMIN_URL is required in a production build');
  }
  // The pin is the licence trust root; a published test key there lets anyone mint a licence. Any
  // build refuses it, staging too: configure.js writes NODE_ENV=production into every installed
  // .env, so a gateway installed from a staging build would refuse to start with it anyway
  // (config/index.ts). Names the variable only: neither the pin nor a key id goes into the message.
  if (holdsPublicTestKey(env.UGPOS_CENTRAL_ADMIN_ROOT_KEYSET)) {
    throw new Error(
      'UGPOS_CENTRAL_ADMIN_ROOT_KEYSET pins a publicly known test key; pin the key set of the ' +
        'Centralni admin this build talks to (GET /v1/keys)'
    );
  }
  if (env.UGPOS_CENTRAL_ADMIN_ROOT_KEYSET?.trim()) {
    defaults.CENTRAL_ADMIN_ROOT_KEYSET = rootKeyset(env.UGPOS_CENTRAL_ADMIN_ROOT_KEYSET);
  } else if (production && defaults.CENTRAL_ADMIN_URL && centralAdminIsDefaultHost) {
    // The first production root (go-live step 10), public data from GET /v1/keys. Only for the default
    // production host: a build for another parent must pin that parent's own key set, and a staging
    // build never gets this one, so staging cannot be mistaken for production or the reverse.
    defaults.CENTRAL_ADMIN_ROOT_KEYSET = rootKeyset(PRODUCTION_ROOT_KEYSET);
  }
  // A production till without the licence trust root would install locked. Staging builds may go
  // without (they only get the warning below), a production build may not.
  if (production && !defaults.CENTRAL_ADMIN_ROOT_KEYSET) {
    throw new Error(
      'UGPOS_CENTRAL_ADMIN_ROOT_KEYSET is required in a production build for this address: ' +
        'pin the key set of the Centralni admin it talks to (GET /v1/keys)'
    );
  }
  if (!defaults.CENTRAL_ADMIN_URL) {
    missing.push(
      'UGPOS_CENTRAL_ADMIN_URL: nije zadat; gateway radi zaključan bez potpune konfiguracije Centralnog admina'
    );
  }
  if (!defaults.CENTRAL_ADMIN_ROOT_KEYSET) {
    missing.push(
      'UGPOS_CENTRAL_ADMIN_ROOT_KEYSET: nije zadat; bez ključa Centralnog admina gateway radi zaključan'
    );
  }
  // The update key decides which updates a till installs. Without it a production gateway never
  // updates (the worker does not start); with a key it cannot read, the same. Both stop a production
  // build, a staging one only gets the warning below. Names the variable, never the key.
  const updateKey = env.UGPOS_UPDATE_TRUSTED_PUBLIC_KEY?.trim();
  if (production) {
    if (!updateKey) {
      throw new Error(
        'UGPOS_UPDATE_TRUSTED_PUBLIC_KEY is required in a production build: the public key ' +
          'the update manifests are signed with (installer/signing/keygen.mjs)'
      );
    }
    const problem = updateKeyProblem(updateKey);
    if (problem) throw new Error(`UGPOS_UPDATE_TRUSTED_PUBLIC_KEY is not usable: ${problem}`);
  }
  for (const key of ['EMPLOYEE_ASSERTION_PUBLIC_KEY', 'UPDATE_TRUSTED_PUBLIC_KEY']) {
    const value = env[`UGPOS_${key}`]?.trim();
    if (value) defaults[key] = value;
    else missing.push(`UGPOS_${key}: nije zadat`);
  }
  const signCommand = env.UGPOS_SIGN_COMMAND?.trim() || undefined;
  if (!signCommand) missing.push('UGPOS_SIGN_COMMAND: Setup.exe neće biti potpisan');

  return { cloudApiUrl, adminWebUrl, signCommand, defaults, missing, buildEnv };
}

/**
 * installer-defaults.json: the keys configure.js writes into .env plus BUILD_ENV, which configure.js
 * and Setup's address check read to decide whether the production rules apply (no flag is passed).
 */
export function installerDefaultsJson({ defaults, buildEnv }) {
  return `${JSON.stringify({ BUILD_ENV: buildEnv, ...defaults }, null, 2)}\n`;
}

// Type declarations and source maps are never loaded at runtime. Dropping them halves the file count and
// keeps the deepest path (nested @smithy copies) under the 260-character limit ISCC and Explorer share.
const NEVER_LOADED = /(\.d\.[cm]?ts|\.map)$|[\\/]dist-types([\\/]|$)/;
// ISCC fails to open a source path above 259 characters (measured: 263 failed, 252 compiled). On the
// target the same files sit under C:\ProgramData\UgostiteljskiPOS\Gateway\installs\<version>\
// (about 70 characters), so the part below the app folder must stay short as well.
export const MAX_STAGE_PATH = 259;
export const MAX_STAGE_RELATIVE_PATH = 185;

function findLongPaths(dir, found, root = dir) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    const rel = relative(root, path).length;
    if (path.length > MAX_STAGE_PATH || rel > MAX_STAGE_RELATIVE_PATH)
      found.push(`path too long (${path.length}, ${rel} below the app folder): ${path}`);
    if (entry.isDirectory() && !entry.isSymbolicLink()) findLongPaths(path, found, root);
  }
}

function findLinks(dir, root, found) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    // Node reports a Windows junction as a symbolic link; never descend through one.
    if (entry.isSymbolicLink())
      found.push(`link under node_modules: ${relative(root, path).split('\\').join('/')}`);
    else if (entry.isDirectory()) findLinks(path, root, found);
  }
}

/** Every problem with stage/app (`appDir`) and its siblings; empty means ready for ISCC. */
export function verifyStage(appDir) {
  const problems = REQUIRED_STAGE_FILES.filter((file) => !existsSync(join(appDir, file))).map(
    (file) => `missing: ${file}`
  );
  // Inno copies a junction's target as plain files, or fails on it; pnpm's isolated layout is all junctions.
  const modules = join(appDir, 'node_modules');
  if (existsSync(modules)) {
    if (lstatSync(modules).isSymbolicLink()) problems.push('link under node_modules: node_modules');
    else findLinks(modules, appDir, problems);
  }
  findLongPaths(appDir, problems);
  return problems;
}

// Directories Node searches for node_modules, nearest first: `dir` and each parent up to `stop`,
// skipping folders that are themselves called node_modules.
function lookupDirs(dir, stop) {
  const dirs = [];
  for (let d = resolve(dir); ; d = dirname(d)) {
    if (basename(d) !== 'node_modules') dirs.push(d);
    if (d === resolve(stop) || dirname(d) === d) return dirs;
  }
}

/**
 * Copies only the packages the app can load in production out of the scratch workspace, with
 * Node's own resolution on both sides. A package INSTANCE is identified by its source folder in
 * the scratch workspace (`wsRoot`), so ws/apps/site-gateway/node_modules/uuid (v11) and
 * ws/node_modules/uuid (v8) stay two different things. `app` (the gateway) and every `local`
 * workspace package (e.g. @pos/config, copied by the caller to destModules/<name> before this
 * runs) resolve their dependencies from their own source folder upwards. A dependency goes to
 * destModules/<name> when that slot is free or already holds the same instance, otherwise it is
 * nested under the requirer. A final pass re-resolves every edge in the destination tree and
 * throws when Node would load another instance than the source tree does.
 * Returns the copied package paths relative to destModules.
 */
export function copyProductionClosure({ wsRoot, destModules, app, local = [] }) {
  const stageRoot = dirname(destModules);
  const placed = new Map(); // destination folder -> source instance
  const edges = []; // { fromDest, name, src } for the final verification
  const localNames = new Set(local.map((pkg) => pkg.name));
  for (const pkg of local) placed.set(join(destModules, pkg.name), resolve(pkg.srcDir));

  const find = (name, srcDir) => {
    for (const d of lookupDirs(srcDir, wsRoot)) {
      const candidate = join(d, 'node_modules', name);
      if (existsSync(join(candidate, 'package.json'))) return candidate;
    }
    return null;
  };
  const slotFrom = (name, destDir) => {
    for (const d of lookupDirs(destDir, stageRoot)) {
      const candidate = join(d, 'node_modules', name);
      if (placed.has(candidate)) return candidate;
    }
    return null;
  };

  const visit = (name, from, optional) => {
    if (localNames.has(name)) return; // already in place; its own dependencies are walked below
    const src = find(name, from.srcDir);
    if (src === null) {
      if (optional) return;
      throw new Error(
        `production dependency ${name} not found from ${relative(wsRoot, from.srcDir).split(sep).join('/') || '<ws>'}`
      );
    }
    edges.push({ fromDest: from.destDir, name, src });
    const slot = slotFrom(name, from.destDir);
    if (slot !== null && placed.get(slot) === src) return; // same instance already copied
    const dest = slot === null ? join(destModules, name) : join(from.destDir, 'node_modules', name);
    if (placed.has(dest)) throw new Error(`${dest} already holds another ${name}`);
    placed.set(dest, src);
    cpSync(src, dest, {
      recursive: true,
      filter: (path) =>
        relative(src, path).split(/[\\/]/)[0] !== 'node_modules' && !NEVER_LOADED.test(path),
    });
    walk(
      { srcDir: src, destDir: dest },
      JSON.parse(readFileSync(join(src, 'package.json'), 'utf8'))
    );
  };
  const walk = (from, manifest) => {
    for (const dep of Object.keys(manifest.dependencies ?? {})) visit(dep, from, false);
    for (const dep of Object.keys(manifest.optionalDependencies ?? {})) visit(dep, from, true);
  };

  walk({ srcDir: app.srcDir, destDir: stageRoot }, app.manifest);
  for (const pkg of local) {
    walk({ srcDir: pkg.srcDir, destDir: join(destModules, pkg.name) }, pkg.manifest);
  }

  for (const { fromDest, name, src } of edges) {
    const slot = slotFrom(name, fromDest);
    if (slot === null || placed.get(slot) !== src) {
      throw new Error(
        `${relative(stageRoot, fromDest) || '<app>'} would load a different ${name} than the scratch install resolves`
      );
    }
  }
  return [...placed.keys()]
    .filter((dest) => ![...localNames].some((name) => dest === join(destModules, name)))
    .map((dest) => relative(destModules, dest).split(sep).join('/'))
    .sort();
}

// Imports of dist/**/*.js that may stay unresolved in the stage. node-windows is a devDependency
// loaded lazily by src/update/update-installer.ts; the updater cannot restart a WinSW service
// anyway (ADR-0021, README known gaps), so it is deliberately not shipped. Anything else that is
// missing fails the build.
export const KNOWN_UNRESOLVED_IMPORTS = ['node-windows'];

const IMPORT_SPECIFIER =
  /(?:\bfrom\s*|\bimport\s*\(\s*|\brequire\s*\(\s*|\bimport\s+)(['"])([^'"\r\n]+)\1/g;
const PACKAGE_SPECIFIER = /^(?:@[a-z0-9._~-]+\/)?[a-z0-9._~-]+(?:\/\S*)?$/i;

/** `@scope/name/sub` -> `@scope/name`, `name/sub` -> `name`. */
export function packageNameOf(specifier) {
  const parts = specifier.split('/');
  return specifier.startsWith('@') ? parts.slice(0, 2).join('/') : parts[0];
}

// Is `./sub` (or `.`) reachable through package.json "exports", under any condition?
function exportsHas(exportsField, key) {
  const isMap =
    exportsField && typeof exportsField === 'object' && !Array.isArray(exportsField)
      ? Object.keys(exportsField).some((k) => k.startsWith('.'))
      : false;
  if (!isMap) return key === '.';
  return Object.keys(exportsField).some((pattern) => {
    if (pattern === key) return true;
    const star = pattern.indexOf('*');
    return (
      star >= 0 &&
      key.startsWith(pattern.slice(0, star)) &&
      key.endsWith(pattern.slice(star + 1)) &&
      key.length >= pattern.length - 1
    );
  });
}

function resolvesInStage(specifier, file, appDir) {
  const name = packageNameOf(specifier);
  for (const d of lookupDirs(dirname(file), appDir)) {
    const pkgDir = join(d, 'node_modules', name);
    const manifestPath = join(pkgDir, 'package.json');
    if (!existsSync(manifestPath)) continue;
    const sub = specifier.slice(name.length); // '' or '/x/y'
    if (sub === '') return true;
    const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
    if (manifest.exports !== undefined) return exportsHas(manifest.exports, `.${sub}`);
    return ['', '.js', '.json', '/index.js'].some((ext) => existsSync(join(pkgDir, sub + ext)));
  }
  return false;
}

function jsFiles(dir) {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) return jsFiles(path);
    return /\.(?:js|mjs|cjs)$/.test(entry.name) ? [path] : [];
  });
}

/**
 * Static scan of appDir/dist (and @pos/config's dist) for bare imports that cannot be resolved from the importing file
 * inside the stage (lookup stops at appDir, so a node_modules outside the stage cannot hide a gap).
 * Returns `specifier (from dist/x.js)` per unresolved import; relative, node: and builtin
 * specifiers are skipped. Dynamic imports with a computed argument are not seen.
 */
export function findUnresolvedImports(appDir, allow = KNOWN_UNRESOLVED_IMPORTS) {
  const unresolved = new Set();
  // The gateway's dist and the dist of the workspace package copied by hand (@pos/config).
  const roots = [join(appDir, 'dist'), join(appDir, 'node_modules', '@pos', 'config', 'dist')];
  for (const file of roots.filter((dir) => existsSync(dir)).flatMap(jsFiles)) {
    // Comments are dropped when they start a line (how tsc emits them): prose such as
    // "from 'mock'" in a JSDoc is not an import.
    const source = readFileSync(file, 'utf8')
      .replace(/^[ \t]*\/\*[\s\S]*?\*\//gm, '')
      .replace(/^[ \t]*\/\/.*$/gm, '');
    for (const match of source.matchAll(IMPORT_SPECIFIER)) {
      const specifier = match[2];
      if (/^[./]|^[a-z][a-z0-9+.-]*:/i.test(specifier) || !PACKAGE_SPECIFIER.test(specifier))
        continue;
      const name = packageNameOf(specifier);
      if (builtinModules.includes(specifier) || builtinModules.includes(name)) continue;
      if (allow.includes(name) || resolvesInStage(specifier, file, appDir)) continue;
      unresolved.add(`${specifier} (from ${relative(appDir, file).split(sep).join('/')})`);
    }
  }
  return [...unresolved].sort();
}

/** The scratch workspace is reused only while this hash of everything pnpm reads is unchanged. */
export function workspaceCacheKey(files, extra = []) {
  const hash = createHash('sha256');
  for (const file of files) hash.update(file).update('\0').update(readFileSync(file)).update('\0');
  for (const text of extra) hash.update(text).update('\0');
  return hash.digest('hex');
}

/** A cached workspace without node_modules (an aborted install) is stale whatever the marker says. */
export function workspaceIsFresh(wsDir, key) {
  const marker = join(wsDir, '.cache-key');
  return (
    existsSync(join(wsDir, 'node_modules')) &&
    existsSync(marker) &&
    readFileSync(marker, 'utf8') === key
  );
}

/**
 * The better-sqlite3 prebuilt is downloaded by prebuild-install, not cached, so its hash is pinned
 * in versions.json. A new better-sqlite3 version has to be pinned deliberately.
 */
export function checkPrebuilt(file, pin, installedVersion) {
  if (installedVersion !== pin.version) {
    throw new Error(
      `better-sqlite3 ${installedVersion} is installed but versions.json pins ${pin.version}; verify the new prebuilt and update versions.json`
    );
  }
  const actual = sha256File(file);
  if (actual !== pin.sha256) {
    throw new Error(
      `${file} has the wrong SHA-256\n  expected ${pin.sha256}\n  actual   ${actual}\nthe prebuilt for better-sqlite3 ${pin.version} changed`
    );
  }
}

/** "6.7.4" from the "Compiler engine version: Inno Setup 6.7.4" line ISCC prints on every compile. */
export function parseIsccVersion(text) {
  return /Compiler engine version:\s*Inno Setup\s+(\d+(?:\.\d+)+)/i.exec(text)?.[1] ?? null;
}

export function versionAtLeast(actual, minimum) {
  const a = actual.split('.').map(Number);
  const b = minimum.split('.').map(Number);
  for (let i = 0; i < Math.max(a.length, b.length); i++) {
    const diff = (a[i] ?? 0) - (b[i] ?? 0);
    if (diff !== 0) return diff > 0;
  }
  return true;
}

/** ISCC flags (the .iss path is appended by the caller). Signing only when a command is given. */
// stageDir is a Windows path (Inno Setup runs only there); win32 keeps the unit test valid on a Linux runner.
export function isccArgs({ version, cloudApiUrl, adminWebUrl, stageDir, signCommand, defaults }) {
  const args = [
    `/DAppVersion=${version}`,
    `/DCloudApiUrl=${cloudApiUrl}`,
    `/DAdminWebUrl=${adminWebUrl}`,
    `/DStageDir=${stageDir}`,
    `/O${win32.dirname(stageDir)}`,
  ];
  // Prefill of the wizard's Centralni Admin step. A build without an address leaves the field empty
  // (a staging Setup must never quietly point at production).
  if (defaults?.CENTRAL_ADMIN_URL) args.push(`/DCentralAdminUrl=${defaults.CENTRAL_ADMIN_URL}`);
  if (signCommand) args.push(`/Sugpos=${signCommand}`, '/DSignToolName=ugpos');
  return args;
}

export function sha256File(path) {
  return createHash('sha256').update(readFileSync(path)).digest('hex');
}

/** The build never downloads its toolchain: a missing or altered cache file stops it. */
export function checkCachedFile(path, expected) {
  if (!existsSync(path))
    throw new Error(`${path} is missing — vidi Task 0 / README (installer/versions.json)`);
  const actual = sha256File(path);
  if (actual !== expected) {
    throw new Error(
      `${path} has the wrong SHA-256\n  expected ${expected}\n  actual   ${actual}\nvidi Task 0 / README`
    );
  }
}

function filesBelow(dir, root = dir) {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    return entry.isDirectory() ? filesBelow(path, root) : [relative(root, path)];
  });
}

/**
 * Zips the verified stage/app (without installer-defaults.json, which holds this installer's own
 * cloud URL and keys) into outDir/bundle-<version>.zip and writes its SHA-256 and an UNSIGNED
 * manifest template. Signing is a separate step with a key this build never sees. The version in
 * the manifest must equal the package.json inside the finished zip.
 */
export function buildUpdateBundle({ appDir, outDir, version, nodeAbi }) {
  const problems = [];
  findLongPaths(appDir, problems);
  if (problems.length > 0) throw new Error(`\n  ${problems.join('\n  ')}`);
  mkdirSync(outDir, { recursive: true });
  const zipPath = join(outDir, `bundle-${version}.zip`);
  const manifestPath = join(outDir, 'manifest.unsigned.json');
  rmSync(manifestPath, { force: true });
  rmSync(zipPath, { force: true });

  const zip = new AdmZip();
  for (const rel of filesBelow(appDir)) {
    const name = rel.split(sep).join('/');
    if (name === 'installer-defaults.json') continue;
    zip.addFile(name, readFileSync(join(appDir, rel)));
  }
  zip.writeZip(zipPath);

  // Read the finished zip back: the check must cover what ships, not what was meant to ship.
  const packed = new AdmZip(zipPath).readAsText('package.json');
  const packedVersion = packed ? JSON.parse(packed).version : undefined;
  if (packedVersion !== version) {
    rmSync(zipPath, { force: true });
    throw new Error(
      `the zip holds package.json version ${packedVersion} but the manifest would say ${version}`
    );
  }

  const bundleSha256 = sha256File(zipPath);
  writeFileSync(`${zipPath}.sha256`, `${bundleSha256}  bundle-${version}.zip\n`);
  const manifest = {
    unsigned: true,
    version,
    bundleSha256,
    bundleBytes: readFileSync(zipPath).length,
    nodeAbi,
  };
  writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);
  return { zipPath, manifestPath, manifest };
}

// ─── The real build ─────────────────────────────────────────────────────────

const quote = (arg) => (/[\s"&|<>^]/.test(arg) ? `"${arg.replace(/"/g, '\\"')}"` : arg);

function run(command, args, options = {}) {
  const line = [command, ...args].map(quote).join(' ');
  console.log(`  > ${line}`);
  // pnpm is a .cmd shim on Windows. Native executables get argv directly so an ISCC signing
  // command containing quotes cannot be changed by cmd.exe parsing.
  const result =
    command === 'pnpm'
      ? spawnSync(line, { stdio: 'inherit', shell: true, ...options })
      : spawnSync(command, args, { stdio: 'inherit', ...options });
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error(`${line} exited with ${result.status}`);
}

// Runs in the bundled node.exe, against the dist that ships. Two things main.ts does at startup:
//  1. a NEW database: createDatabase applies schema.sql and the migrations, and the version it
//     reaches must be the SCHEMA_VERSION of that same dist (a table count alone passes a
//     migration that stopped halfway);
//  2. an UPGRADE: a database an older gateway left behind (argv[4], the schema of v30 in
//     installer/fixtures, with one row of data) is opened by this dist. It must reach the same
//     version, keep its data and pass integrity_check; fresh databases never run the ALTER steps.
export const STARTUP_SMOKE = `
import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
const connection = process.argv[1];
const { createDatabase } = await import(connection);
const { SCHEMA_VERSION } = await import(new URL('./migrate.js', connection).href);
const reached = (db) => db.prepare('select max(version) as v from schema_version').get().v;

const db = createDatabase({ filename: process.argv[2], wal: true });
const tables = db.prepare("select count(*) as n from sqlite_master where type = 'table'").get().n;
const freshVersion = reached(db);
db.close();
if (tables === 0) throw new Error('migrations created no tables');
if (freshVersion !== SCHEMA_VERSION)
  throw new Error('a new database reached schema ' + freshVersion + ', the code says ' + SCHEMA_VERSION);
console.log('  startup smoke ok: ' + tables + ' tables, schema ' + freshVersion);

if (process.argv[3] && process.argv[4]) {
  const Database = createRequire(connection)('better-sqlite3');
  const old = new Database(process.argv[3]);
  old.exec(readFileSync(process.argv[4], 'utf8'));
  old.prepare('insert into schema_version (version) values (30)').run();
  old.prepare("insert into local_config (key, value) values ('upgrade_smoke', 'kept')").run();
  old.close();

  const upgraded = createDatabase({ filename: process.argv[3], wal: true });
  const version = reached(upgraded);
  const kept = upgraded.prepare("select value from local_config where key = 'upgrade_smoke'").get();
  const integrity = upgraded.pragma('integrity_check', { simple: true });
  const rows = upgraded.prepare('select count(*) as n from schema_version').get().n;
  upgraded.close();
  if (version !== SCHEMA_VERSION)
    throw new Error('upgrading a v30 database reached schema ' + version + ', the code says ' + SCHEMA_VERSION);
  if (!kept || kept.value !== 'kept') throw new Error('upgrading a v30 database lost its data');
  if (integrity !== 'ok') throw new Error('upgraded database failed integrity_check: ' + integrity);
  if (rows !== 1) throw new Error('upgraded database has ' + rows + ' schema_version rows, not 1');
  console.log('  upgrade smoke ok: v30 -> v' + version + ', data kept');
}
`;

/** ISCC prints its engine version only while compiling, so probe it with a script that fails fast. */
function isccEngineVersion(iscc) {
  const dir = mkdtempSync(join(tmpdir(), 'gw-iscc-'));
  try {
    const probe = join(dir, 'probe.iss');
    writeFileSync(probe, '[Setup]\nNoSuchDirective=1\n');
    const result = spawnSync(iscc, [probe], { encoding: 'utf8' });
    const version = parseIsccVersion(`${result.stdout ?? ''}\n${result.stderr ?? ''}`);
    if (!version) throw new Error(`could not read the version from ${iscc}`);
    return version;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function step(name, fn) {
  console.log(`\n[build] ${name}`);
  try {
    fn();
  } catch (error) {
    console.error(
      `\n[build] FAILED at "${name}": ${error instanceof Error ? error.message : String(error)}`
    );
    process.exit(1);
  }
}

function main() {
  const installerDir = dirname(fileURLToPath(import.meta.url));
  const gatewayDir = resolve(installerDir, '..');
  const repoRoot = resolve(gatewayDir, '../..');
  // A checkout deep in a long path (a git worktree) pushes the staged node_modules past the 259
  // character limit the stage check enforces; UGPOS_BUILD_OUT_DIR moves stage, ws and the Setup.exe
  // to a short folder.
  const outDir = process.env.UGPOS_BUILD_OUT_DIR?.trim()
    ? resolve(process.env.UGPOS_BUILD_OUT_DIR.trim())
    : join(installerDir, 'out');
  const stageDir = join(outDir, 'stage');
  const appDir = join(stageDir, 'app');
  const versions = JSON.parse(readFileSync(join(installerDir, 'versions.json'), 'utf8'));
  const version = JSON.parse(readFileSync(join(gatewayDir, 'package.json'), 'utf8')).version;
  const nodeZip = join(installerDir, '.cache', versions.node.file);
  const winsw = join(installerDir, '.cache', versions.winsw.file);

  let inputs;
  step('inputs and toolchain cache', () => {
    inputs = readInputs(process.env);
    checkCachedFile(nodeZip, versions.node.sha256);
    checkCachedFile(winsw, versions.winsw.sha256);
    console.log(
      `  version ${version}, cloud ${inputs.cloudApiUrl}, admin-web ${inputs.adminWebUrl}`
    );
    for (const line of inputs.missing) console.log(`  ! ${line}`);
  });

  step('1. build the gateway and its workspace dependencies', () => {
    // tsc never deletes output of a source file that no longer exists; only the gateway's own dist
    // is cleaned, so a removed module cannot ship.
    rmSync(join(gatewayDir, 'dist'), { recursive: true, force: true });
    run('pnpm', ['--filter', '@ugostiteljski-pos/site-gateway...', 'run', 'build'], {
      cwd: repoRoot,
    });
  });

  step('2. production node_modules (hoisted, real folders only)', () => {
    // `pnpm deploy` with a hoisted linker installs over the dev workspace (measured: removes
    // packages/config/node_modules, rewrites pnpm-lock.yaml). A scratch workspace holding only the
    // manifests, the lockfile and the built config package gives the same locked versions without
    // touching the checkout.
    const wsDir = join(stageDir, '..', 'ws');
    const pnpmVersion = spawnSync('pnpm --version', {
      shell: true,
      encoding: 'utf8',
    }).stdout.trim();
    if (!pnpmVersion) throw new Error('pnpm --version printed nothing; is pnpm installed?');
    // The lockfile points at files in the checkout: patchedDependencies under patches/ and the
    // @platform tarballs under vendor/. The frozen install opens them, so the scratch workspace
    // needs the same folders, and a changed file must rebuild it.
    const sideDirs = ['patches', 'vendor'].filter((dir) => existsSync(join(repoRoot, dir)));
    const listFiles = (dir) =>
      readdirSync(join(repoRoot, dir), { withFileTypes: true })
        .sort((a, b) => a.name.localeCompare(b.name))
        .flatMap((entry) =>
          entry.isDirectory() ? listFiles(join(dir, entry.name)) : [join(dir, entry.name)]
        );
    const patchFiles = sideDirs.flatMap(listFiles);
    const key = workspaceCacheKey(
      [
        'pnpm-lock.yaml',
        '.npmrc',
        'package.json',
        join('apps', 'site-gateway', 'package.json'),
        join('packages', 'config', 'package.json'),
        ...patchFiles,
      ].map((file) => join(repoRoot, file)),
      [`pnpm ${pnpmVersion}`]
    );
    if (!workspaceIsFresh(wsDir, key)) {
      rmSync(wsDir, { recursive: true, force: true });
      mkdirSync(join(wsDir, 'apps', 'site-gateway'), { recursive: true });
      mkdirSync(join(wsDir, 'packages', 'config'), { recursive: true });
      for (const file of ['pnpm-lock.yaml', '.npmrc', 'package.json'])
        cpSync(join(repoRoot, file), join(wsDir, file));
      for (const dir of sideDirs)
        cpSync(join(repoRoot, dir), join(wsDir, dir), { recursive: true });
      writeFileSync(
        join(wsDir, 'pnpm-workspace.yaml'),
        'packages:\n  - "apps/*"\n  - "packages/*"\n'
      );
      cpSync(join(gatewayDir, 'package.json'), join(wsDir, 'apps', 'site-gateway', 'package.json'));
      cpSync(
        join(repoRoot, 'packages', 'config', 'package.json'),
        join(wsDir, 'packages', 'config', 'package.json')
      );
      run(
        'pnpm',
        [
          'install',
          '--frozen-lockfile',
          '--prod',
          // Step 3 fetches the prebuilt better-sqlite3; compiling it here needs Visual Studio.
          '--ignore-scripts',
          '--config.node-linker=hoisted',
          '--filter',
          '@ugostiteljski-pos/site-gateway...',
        ],
        { cwd: wsDir }
      );
      writeFileSync(join(wsDir, '.cache-key'), key);
    }

    rmSync(stageDir, { recursive: true, force: true });
    mkdirSync(appDir, { recursive: true });
    cpSync(join(gatewayDir, 'package.json'), join(appDir, 'package.json'));
    cpSync(join(gatewayDir, 'dist'), join(appDir, 'dist'), { recursive: true });
    // The workspace package is a symlink in the scratch app; ship a real copy (no junction) and
    // let the closure add its dependencies (zod, @aws-sdk/client-ssm) next to or under it.
    const configManifest = JSON.parse(
      readFileSync(join(repoRoot, 'packages', 'config', 'package.json'), 'utf8')
    );
    const configDir = join(appDir, 'node_modules', '@pos', 'config');
    mkdirSync(configDir, { recursive: true });
    cpSync(join(repoRoot, 'packages', 'config', 'package.json'), join(configDir, 'package.json'));
    cpSync(join(repoRoot, 'packages', 'config', 'dist'), join(configDir, 'dist'), {
      recursive: true,
    });
    const copied = copyProductionClosure({
      wsRoot: wsDir,
      destModules: join(appDir, 'node_modules'),
      app: {
        srcDir: join(wsDir, 'apps', 'site-gateway'),
        manifest: JSON.parse(readFileSync(join(gatewayDir, 'package.json'), 'utf8')),
      },
      local: [
        {
          name: '@pos/config',
          srcDir: join(wsDir, 'packages', 'config'),
          manifest: configManifest,
        },
      ],
    });
    console.log('  production packages copied: ' + copied.length);
  });

  step(`3. better-sqlite3 prebuilt binary for Node ${versions.node.version} win32 x64`, () => {
    const addon = join(appDir, 'node_modules', 'better-sqlite3');
    // prebuild-install may sit next to or under better-sqlite3, depending on the closure placement.
    const prebuild = createRequire(join(addon, 'package.json')).resolve('prebuild-install/bin.js');
    run(
      process.execPath,
      [
        prebuild,
        '--runtime',
        'node',
        '--target',
        versions.node.version,
        '--arch',
        'x64',
        '--platform',
        'win32',
      ],
      {
        cwd: addon,
      }
    );
    checkPrebuilt(
      join(addon, 'build', 'Release', 'better_sqlite3.node'),
      versions.betterSqlite3,
      JSON.parse(readFileSync(join(addon, 'package.json'), 'utf8')).version
    );
  });

  step('4. schema.sql next to dist/database/migrate.js', () => {
    copyFileSync(
      join(gatewayDir, 'src', 'database', 'schema.sql'),
      join(appDir, 'dist', 'database', 'schema.sql')
    );
  });

  step('5. pos-web and kds-web served by the gateway', () => {
    const filters = ['--filter', '@pos/pos-web...', '--filter', '@pos/kds-web...'];
    // Unlike step 2 this install runs in the real checkout (the web builds need the dev
    // dependencies there); it is frozen, so it changes node_modules but never the lockfile.
    run('pnpm', ['install', '--frozen-lockfile', '--ignore-scripts', ...filters], {
      cwd: repoRoot,
    });
    const env = {
      ...process.env,
      VITE_SERVED_BY_GATEWAY: '1',
      VITE_START_PAGE_URL: `${inputs.adminWebUrl}/uredjaj`,
    };
    run('pnpm', [...filters, 'run', 'build'], { cwd: repoRoot, env });
    cpSync(join(repoRoot, 'apps', 'pos-web', 'dist'), join(appDir, 'web', 'pos'), {
      recursive: true,
    });
    cpSync(join(repoRoot, 'apps', 'kds-web', 'dist'), join(appDir, 'web', 'kds'), {
      recursive: true,
    });
  });

  step('6. bundled node.exe and the WinSW service host', () => {
    const zip = new AdmZip(nodeZip);
    const folder = versions.node.file.replace(/\.zip$/, '');
    for (const name of ['node.exe', 'LICENSE']) {
      const entry = zip.getEntry(`${folder}/${name}`);
      if (!entry) throw new Error(`${folder}/${name} not in ${versions.node.file}`);
      zip.extractEntryTo(entry, join(stageDir, 'node'), false, true);
    }
    mkdirSync(join(stageDir, 'service'), { recursive: true });
    copyFileSync(winsw, join(stageDir, 'service', SERVICE_EXE));
  });

  step('7. pre-flight files and installer-defaults.json', () => {
    const preflight = join(stageDir, 'preflight');
    mkdirSync(join(preflight, 'installer'), { recursive: true });
    mkdirSync(join(preflight, 'components'), { recursive: true });
    writeFileSync(join(preflight, 'package.json'), `${JSON.stringify({ type: 'module' })}\n`);
    // A source not built yet is left out here and named by verifyStage in step 8.
    for (const file of PREFLIGHT_DIST_FILES) {
      const source = join(appDir, 'dist', file);
      if (existsSync(source)) copyFileSync(source, join(preflight, file));
    }
    writeFileSync(join(appDir, 'installer-defaults.json'), installerDefaultsJson(inputs));
    // Setup's address check reads the same file before the install copies anything.
    copyFileSync(
      join(appDir, 'installer-defaults.json'),
      join(preflight, 'installer-defaults.json')
    );
  });

  step('8. verify the stage and smoke-test the bundled node.exe', () => {
    const problems = verifyStage(appDir);
    for (const unresolved of findUnresolvedImports(appDir))
      problems.push(`unresolved import: ${unresolved}`);
    // The smokes run even when files are missing, so one run reports everything.
    const nodeExe = join(stageDir, 'node', 'node.exe');
    const smoke = (label, args) => {
      const result = spawnSync(nodeExe, args, {
        cwd: appDir,
        stdio: ['ignore', 'inherit', 'pipe'],
        encoding: 'utf8',
      });
      if (result.error) problems.push(`${label}: ${result.error.message}`);
      else if (result.status !== 0)
        problems.push(
          `${label}: bundled node.exe exited ${result.status}: ${result.stderr.trim()}`
        );
    };
    smoke('smoke', [
      '-e',
      "new (require('better-sqlite3'))(':memory:').prepare('select 1').get(); console.log('  smoke ok: ' + process.version)",
    ]);
    // The startup path of main.ts: a file-backed database in a throwaway folder, WAL on, schema and
    // migrations applied, then closed.
    const scratch = mkdtempSync(join(tmpdir(), 'gw-smoke-'));
    try {
      smoke('startup smoke', [
        '--input-type=module',
        '-e',
        STARTUP_SMOKE,
        pathToFileURL(join(appDir, 'dist', 'database', 'connection.js')).href,
        join(scratch, 'gateway.db'),
        join(scratch, 'upgrade.db'),
        join(installerDir, 'fixtures', 'schema-v30.sql'),
      ]);
    } finally {
      rmSync(scratch, { recursive: true, force: true });
    }
    if (problems.length > 0) throw new Error(`\n  ${problems.join('\n  ')}`);
  });

  if (process.argv.includes('--update-zip')) {
    step('8b. update bundle (UNSIGNED manifest template)', () => {
      const abi = spawnSync(
        join(stageDir, 'node', 'node.exe'),
        ['-p', 'process.versions.modules'],
        { encoding: 'utf8' }
      );
      if (abi.status !== 0 || !abi.stdout.trim())
        throw new Error(`could not read nodeAbi from the bundled node.exe: ${abi.stderr}`);
      const { zipPath, manifestPath, manifest } = buildUpdateBundle({
        appDir,
        outDir: join(outDir, 'update'),
        version,
        nodeAbi: abi.stdout.trim(),
      });
      console.log(`  ${zipPath} (${manifest.bundleBytes} bytes, sha256 ${manifest.bundleSha256})`);
      console.log(`  ${manifestPath} is UNSIGNED; signing is a separate, manual step`);
    });
  }

  if (process.argv.includes('--stage-only')) {
    console.log(`\n[build] stage ready at ${stageDir} (--stage-only: ISCC skipped)`);
    return;
  }

  step('9. compile the installer with Inno Setup', () => {
    const iss = join(installerDir, 'gateway.iss');
    if (!existsSync(iss)) throw new Error(`${iss} does not exist (Task 6)`);
    const iscc = process.env.ISCC_PATH || 'C:\\Program Files (x86)\\Inno Setup 6\\ISCC.exe';
    if (!existsSync(iscc))
      throw new Error(
        `ISCC not found at ${iscc} (set ISCC_PATH; Inno Setup >= ${versions.isccMinVersion})`
      );
    const isccVersion = isccEngineVersion(iscc);
    if (!versionAtLeast(isccVersion, versions.isccMinVersion))
      throw new Error(`ISCC ${isccVersion} is older than the required ${versions.isccMinVersion}`);
    console.log(`  ISCC ${isccVersion}`);
    // A Setup.exe left by an earlier build must never pass for this one.
    const exe = join(outDir, 'UgostiteljskiPOS-Gateway-Setup.exe');
    rmSync(exe, { force: true });
    run(iscc, [...isccArgs({ ...inputs, version, stageDir }), iss]);
    if (!existsSync(exe)) throw new Error(`ISCC exited 0 but ${exe} was not produced`);
    console.log(`\n[build] ${exe}`);
    if (!inputs.signCommand)
      console.warn('[build] WARNING: this Setup.exe is UNSIGNED (UGPOS_SIGN_COMMAND is not set)');
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) main();
