// Builds UgostiteljskiPOS-Gateway-Setup.exe: stages the gateway with its own Node runtime, the
// service host and the pre-flight checks under installer/out/stage, proves the bundled node.exe
// loads the staged native addon, then compiles installer/gateway.iss with Inno Setup.
// Mirrors infrastructure/docker/Dockerfile.site-gateway. Every failing step exits 1 with its name.
//
//   UGPOS_CLOUD_API_URL=... UGPOS_ADMIN_WEB_URL=... node installer/build.mjs
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  copyFileSync,
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import AdmZip from 'adm-zip';

const SERVICE_EXE = 'UgostiteljskiPOS-Gateway.exe';

/** Paths relative to stage/app that the wizard (Task 6) installs or executes. */
export const REQUIRED_STAGE_FILES = [
  'package.json',
  'installer-defaults.json',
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
];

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

// The gateway reads CENTRAL_ADMIN_ROOT_KEYSET as JSON or base64 of it (config/index.ts); the .env
// line must be one line, so JSON is base64-encoded and anything that is neither is refused here.
function rootKeyset(raw) {
  const value = raw.trim();
  const parses = (text) => {
    try {
      JSON.parse(text);
      return true;
    } catch {
      return false;
    }
  };
  if (parses(value)) return Buffer.from(value).toString('base64');
  if (/^[A-Za-z0-9+/=\s]+$/.test(value) && parses(Buffer.from(value, 'base64').toString('utf8')))
    return value.replace(/\s/g, '');
  throw new Error('UGPOS_CENTRAL_ADMIN_ROOT_KEYSET is neither JSON nor base64 of JSON');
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

  if (env.UGPOS_CENTRAL_ADMIN_URL?.trim())
    defaults.CENTRAL_ADMIN_URL = httpUrl(env, 'UGPOS_CENTRAL_ADMIN_URL');
  if (env.UGPOS_CENTRAL_ADMIN_ROOT_KEYSET?.trim())
    defaults.CENTRAL_ADMIN_ROOT_KEYSET = rootKeyset(env.UGPOS_CENTRAL_ADMIN_ROOT_KEYSET);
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
  for (const key of ['EMPLOYEE_ASSERTION_PUBLIC_KEY', 'UPDATE_TRUSTED_PUBLIC_KEY']) {
    const value = env[`UGPOS_${key}`]?.trim();
    if (value) defaults[key] = value;
    else missing.push(`UGPOS_${key}: nije zadat`);
  }
  const signCommand = env.UGPOS_SIGN_COMMAND?.trim() || undefined;
  if (!signCommand) missing.push('UGPOS_SIGN_COMMAND: Setup.exe neće biti potpisan');

  return { cloudApiUrl, adminWebUrl, signCommand, defaults, missing };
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
  return problems;
}

/**
 * Copies only the packages the app can load in production out of a hoisted node_modules.
 * The scratch install holds every package of the lockfile; this follows `dependencies` and
 * `optionalDependencies` from the app's package.json with Node's own lookup (nearest
 * node_modules upwards), so versions stay exactly the locked ones and nested copies keep their path.
 * Returns the copied package paths, relative to the node_modules folder.
 */
export function copyProductionClosure(appPackageJson, sourceModules, destModules, skip = []) {
  const copied = new Set();
  const resolveFrom = (name, fromRel) => {
    // Node's lookup: the package's own node_modules, then each enclosing one, then the top level.
    const parts = fromRel === '' ? [] : fromRel.split('/node_modules/');
    for (let k = parts.length; k >= 0; k--) {
      const prefix = parts.slice(0, k).join('/node_modules/');
      const candidate = prefix === '' ? name : prefix + '/node_modules/' + name;
      if (existsSync(join(sourceModules, candidate, 'package.json'))) return candidate;
    }
    return null;
  };
  const visit = (name, fromDir, optional) => {
    const rel = resolveFrom(name, fromDir);
    if (rel === null) {
      if (optional) return;
      throw new Error(`production dependency ${name} not found from ${fromDir || '<app>'}`);
    }
    if (copied.has(rel)) return;
    copied.add(rel);
    const source = join(sourceModules, rel);
    cpSync(source, join(destModules, rel), {
      recursive: true,
      filter: (path) => relative(source, path).split(/[\\/]/)[0] !== 'node_modules',
    });
    const manifest = JSON.parse(readFileSync(join(source, 'package.json'), 'utf8'));
    for (const dep of Object.keys(manifest.dependencies ?? {})) visit(dep, rel, false);
    for (const dep of Object.keys(manifest.optionalDependencies ?? {})) visit(dep, rel, true);
  };
  for (const dep of Object.keys(appPackageJson.dependencies ?? {})) {
    if (!skip.includes(dep)) visit(dep, '', false);
  }
  for (const dep of Object.keys(appPackageJson.optionalDependencies ?? {})) visit(dep, '', true);
  return [...copied].sort();
}

/** ISCC flags (the .iss path is appended by the caller). Signing only when a command is given. */
export function isccArgs({ version, cloudApiUrl, adminWebUrl, stageDir, signCommand }) {
  const args = [
    `/DAppVersion=${version}`,
    `/DCloudApiUrl=${cloudApiUrl}`,
    `/DAdminWebUrl=${adminWebUrl}`,
    `/DStageDir=${stageDir}`,
    `/O${dirname(stageDir)}`,
  ];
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
  const outDir = join(installerDir, 'out');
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
    const lockSha = sha256File(join(repoRoot, 'pnpm-lock.yaml'));
    const marker = join(wsDir, '.lock-sha');
    const cached = existsSync(marker) && readFileSync(marker, 'utf8') === lockSha;
    if (!cached) {
      rmSync(wsDir, { recursive: true, force: true });
      mkdirSync(join(wsDir, 'apps', 'site-gateway'), { recursive: true });
      mkdirSync(join(wsDir, 'packages', 'config'), { recursive: true });
      for (const file of ['pnpm-lock.yaml', '.npmrc', 'package.json'])
        cpSync(join(repoRoot, file), join(wsDir, file));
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
      writeFileSync(marker, lockSha);
    }

    rmSync(stageDir, { recursive: true, force: true });
    mkdirSync(appDir, { recursive: true });
    cpSync(join(gatewayDir, 'package.json'), join(appDir, 'package.json'));
    cpSync(join(gatewayDir, 'dist'), join(appDir, 'dist'), { recursive: true });
    const copied = copyProductionClosure(
      JSON.parse(readFileSync(join(gatewayDir, 'package.json'), 'utf8')),
      join(wsDir, 'node_modules'),
      join(appDir, 'node_modules'),
      ['@pos/config'] // a junction in the scratch app; copied for real below
    );
    console.log('  production packages copied: ' + copied.length);
    // The workspace package is a junction in the scratch app; ship a real copy instead.
    const configDir = join(appDir, 'node_modules', '@pos', 'config');
    mkdirSync(configDir, { recursive: true });
    cpSync(join(repoRoot, 'packages', 'config', 'package.json'), join(configDir, 'package.json'));
    cpSync(join(repoRoot, 'packages', 'config', 'dist'), join(configDir, 'dist'), {
      recursive: true,
    });
  });

  step(`3. better-sqlite3 prebuilt binary for Node ${versions.node.version} win32 x64`, () => {
    const addon = join(appDir, 'node_modules', 'better-sqlite3');
    const prebuild = join(appDir, 'node_modules', 'prebuild-install', 'bin.js');
    if (!existsSync(prebuild))
      throw new Error(`${prebuild} not found (deploy layout is not hoisted?)`);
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
  });

  step('4. schema.sql next to dist/database/migrate.js', () => {
    copyFileSync(
      join(gatewayDir, 'src', 'database', 'schema.sql'),
      join(appDir, 'dist', 'database', 'schema.sql')
    );
  });

  step('5. pos-web and kds-web served by the gateway', () => {
    const filters = ['--filter', '@pos/pos-web...', '--filter', '@pos/kds-web...'];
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
    for (const file of [
      'installer/preflight.js',
      'installer/constants.js',
      'components/lan-urls.js',
    ]) {
      const source = join(appDir, 'dist', file);
      if (existsSync(source)) copyFileSync(source, join(preflight, file));
    }
    writeFileSync(
      join(appDir, 'installer-defaults.json'),
      `${JSON.stringify(inputs.defaults, null, 2)}\n`
    );
  });

  step('8. verify the stage and smoke-test the bundled node.exe', () => {
    const problems = verifyStage(appDir);
    // The smoke runs even when files are missing, so one run reports both.
    const smoke = spawnSync(
      join(stageDir, 'node', 'node.exe'),
      [
        '-e',
        "new (require('better-sqlite3'))(':memory:').prepare('select 1').get(); console.log('  smoke ok: ' + process.version)",
      ],
      { cwd: appDir, stdio: ['ignore', 'inherit', 'pipe'], encoding: 'utf8' }
    );
    if (smoke.error) problems.push(`smoke: ${smoke.error.message}`);
    else if (smoke.status !== 0)
      problems.push(`smoke: bundled node.exe exited ${smoke.status}: ${smoke.stderr.trim()}`);
    if (problems.length > 0) throw new Error(`\n  ${problems.join('\n  ')}`);
  });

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
    run(iscc, [...isccArgs({ ...inputs, version, stageDir }), iss]);
    const exe = join(outDir, 'UgostiteljskiPOS-Gateway-Setup.exe');
    if (!existsSync(exe)) throw new Error(`ISCC exited 0 but ${exe} does not exist`);
    console.log(`\n[build] ${exe}`);
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) main();
