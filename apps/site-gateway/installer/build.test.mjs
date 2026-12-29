import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { generateKeyPairSync } from 'node:crypto';
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import {
  checkCachedFile,
  checkPrebuilt,
  copyProductionClosure,
  findUnresolvedImports,
  isccArgs,
  packageNameOf,
  parseIsccVersion,
  readInputs,
  updateKeyProblem,
  REQUIRED_STAGE_FILES,
  sha256File,
  STARTUP_SMOKE,
  MAX_STAGE_PATH,
  MAX_STAGE_RELATIVE_PATH,
  buildUpdateBundle,
  verifyStage,
  versionAtLeast,
  workspaceCacheKey,
  workspaceIsFresh,
} from './build.mjs';
import AdmZip from 'adm-zip';
import { parseTrustedKeys } from '../src/update/update-manifest.ts';

const dirs = [];
function tempDir() {
  const dir = mkdtempSync(join(tmpdir(), 'gw-build-'));
  dirs.push(dir);
  return dir;
}
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

// A key set the gateway accepts (parseRootKeySet): 43-character base64url public key = 32 bytes.
const VALID_KEYSET = JSON.stringify({
  issued_at: '2026-12-01T00:00:00Z',
  keys: [
    {
      key_id: 'root-1',
      public_key: Buffer.alloc(32, 7).toString('base64url'),
      active_from: '2026-12-01T00:00:00Z',
      active_until: null,
    },
  ],
});

const required = {
  UGPOS_CLOUD_API_URL: 'http://cloud.test:13000',
  UGPOS_ADMIN_WEB_URL: 'http://admin.test:13001/',
  UGPOS_BUILD_ENV: 'staging',
};

describe('readInputs', () => {
  it('refuses to build without UGPOS_CLOUD_API_URL or UGPOS_ADMIN_WEB_URL', () => {
    expect(() => readInputs({ UGPOS_ADMIN_WEB_URL: 'http://a.test' })).toThrow(
      /UGPOS_CLOUD_API_URL/
    );
    expect(() => readInputs({ UGPOS_CLOUD_API_URL: 'http://a.test' })).toThrow(
      /UGPOS_ADMIN_WEB_URL/
    );
    expect(() => readInputs({ ...required, UGPOS_CLOUD_API_URL: 'not a url' })).toThrow(
      /UGPOS_CLOUD_API_URL/
    );
  });

  it('base64-encodes the root keyset and never emits CENTRAL_ADMIN_ALLOW_INSECURE', () => {
    const keyset = VALID_KEYSET;
    const inputs = readInputs({
      ...required,
      UGPOS_CENTRAL_ADMIN_URL: 'http://central.test',
      UGPOS_CENTRAL_ADMIN_ROOT_KEYSET: keyset,
      CENTRAL_ADMIN_ALLOW_INSECURE: 'true',
      UGPOS_CENTRAL_ADMIN_ALLOW_INSECURE: 'true',
    });
    expect(inputs.defaults.CENTRAL_ADMIN_ROOT_KEYSET).toBe(Buffer.from(keyset).toString('base64'));
    expect(inputs.defaults.CLOUD_API_URL).toBe('http://cloud.test:13000');
    expect(inputs.adminWebUrl).toBe('http://admin.test:13001');
    // A keyset that is already base64 of JSON stays as given; garbage is refused.
    const b64 = Buffer.from(keyset).toString('base64');
    expect(
      readInputs({ ...required, UGPOS_CENTRAL_ADMIN_ROOT_KEYSET: b64 }).defaults
        .CENTRAL_ADMIN_ROOT_KEYSET
    ).toBe(b64);
    expect(() => readInputs({ ...required, UGPOS_CENTRAL_ADMIN_ROOT_KEYSET: 'nope' })).toThrow(
      /ROOT_KEYSET/
    );
  });

  it.each([
    ['issued_at with 9 decimals', (k) => (k.issued_at = '2026-12-01T00:00:00.123456789Z')],
    ['issued_at with 4 decimals', (k) => (k.issued_at = '2026-12-01T00:00:00.1234Z')],
    ['issued_at on a day that does not exist', (k) => (k.issued_at = '2026-02-30T00:00:00Z')],
    ['active_from with 4 decimals', (k) => (k.keys[0].active_from = '2026-12-01T00:00:00.0001Z')],
    [
      'active_from on a day that does not exist',
      (k) => (k.keys[0].active_from = '2026-11-31T00:00:00Z'),
    ],
    [
      'active_until with 9 decimals',
      (k) => (k.keys[0].active_until = '2027-12-01T00:00:00.000000001Z'),
    ],
  ])('refuses a pin the gateway would refuse: %s', (_name, mutate) => {
    const set = JSON.parse(VALID_KEYSET);
    mutate(set);
    expect(() =>
      readInputs({ ...required, UGPOS_CENTRAL_ADMIN_ROOT_KEYSET: JSON.stringify(set) })
    ).toThrow(/ROOT_KEYSET/);
  });

  it('takes a pin with 0 or 3 decimals on its times', () => {
    const set = JSON.parse(VALID_KEYSET);
    set.issued_at = '2026-12-01T00:00:00.123Z';
    set.keys[0].active_from = '2026-12-01T00:00:00.000Z';
    expect(() =>
      readInputs({ ...required, UGPOS_CENTRAL_ADMIN_ROOT_KEYSET: JSON.stringify(set) })
    ).not.toThrow();
  });

  it('names every missing optional value in the summary', () => {
    const inputs = readInputs(required);
    expect(inputs.missing.join('\n')).toMatch(/zaključan/);
    expect(Object.keys(inputs.defaults)).toEqual(['CLOUD_API_URL']);
  });

  it('names only the missing Central admin values when its config is partial', () => {
    const withoutKeyset = readInputs({
      ...required,
      UGPOS_CENTRAL_ADMIN_URL: 'http://central.test',
    });
    expect(withoutKeyset.missing.join('\n')).toMatch(/UGPOS_CENTRAL_ADMIN_ROOT_KEYSET/);
    expect(withoutKeyset.missing.join('\n')).not.toMatch(/UGPOS_CENTRAL_ADMIN_URL \/ UGPOS/);

    const withoutUrl = readInputs({
      ...required,
      UGPOS_CENTRAL_ADMIN_ROOT_KEYSET: VALID_KEYSET,
    });
    expect(withoutUrl.missing.join('\n')).toMatch(/UGPOS_CENTRAL_ADMIN_URL/);
    expect(withoutUrl.missing.join('\n')).not.toMatch(/UGPOS_CENTRAL_ADMIN_URL \/ UGPOS/);
  });
});

describe('a production build stops without its trust inputs (A1)', () => {
  const spki = (type) =>
    generateKeyPairSync(type, type === 'rsa' ? { modulusLength: 2048 } : undefined)
      .publicKey.export({ format: 'der', type: 'spki' })
      .toString('base64');
  const UPDATE_KEY = spki('ed25519');
  // Key generation is the only slow step (a 2048-bit RSA key takes 0.1 s to several seconds on a
  // loaded runner): do it once while the suite is collected, not inside a test with a timeout.
  const KEY_B = spki('ed25519');
  const RSA_KEY = spki('rsa');
  const production = {
    UGPOS_CLOUD_API_URL: 'https://cloud.example.test',
    UGPOS_ADMIN_WEB_URL: 'https://pos.example.test',
    UGPOS_BUILD_ENV: 'production',
    UGPOS_CENTRAL_ADMIN_URL: 'https://admin.ald1n.com',
    UGPOS_UPDATE_TRUSTED_PUBLIC_KEY: UPDATE_KEY,
  };

  it('builds with the address, the root and the update key; only the signature is a warning', () => {
    const inputs = readInputs(production);
    expect(inputs.defaults.CENTRAL_ADMIN_URL).toBe('https://admin.ald1n.com');
    expect(inputs.defaults.CENTRAL_ADMIN_ROOT_KEYSET).toBeTruthy();
    expect(inputs.defaults.UPDATE_TRUSTED_PUBLIC_KEY).toBe(UPDATE_KEY);
    expect(inputs.signCommand).toBeUndefined();
    expect(inputs.missing.some((l) => l.startsWith('UGPOS_SIGN_COMMAND'))).toBe(true);
    expect(inputs.missing.some((l) => l.includes('UPDATE_TRUSTED_PUBLIC_KEY'))).toBe(false);
  });

  it('fails without the Central admin address', () => {
    const { UGPOS_CENTRAL_ADMIN_URL, ...without } = production;
    expect(() => readInputs(without)).toThrow(/UGPOS_CENTRAL_ADMIN_URL is required/);
    expect(() => readInputs({ ...production, UGPOS_CENTRAL_ADMIN_URL: '  ' })).toThrow(
      /UGPOS_CENTRAL_ADMIN_URL is required/
    );
  });

  it('fails without the root key set when the address is not the default host', () => {
    expect(() =>
      readInputs({ ...production, UGPOS_CENTRAL_ADMIN_URL: 'https://central.restoran-primer.com' })
    ).toThrow(/UGPOS_CENTRAL_ADMIN_ROOT_KEYSET is required/);
  });

  it('fails without the update public key', () => {
    const { UGPOS_UPDATE_TRUSTED_PUBLIC_KEY, ...without } = production;
    expect(() => readInputs(without)).toThrow(/UGPOS_UPDATE_TRUSTED_PUBLIC_KEY is required/);
    expect(() => readInputs({ ...production, UGPOS_UPDATE_TRUSTED_PUBLIC_KEY: ' ' })).toThrow(
      /UGPOS_UPDATE_TRUSTED_PUBLIC_KEY is required/
    );
  });

  it('fails on an update key the gateway could not use, without printing it', () => {
    const rsa = RSA_KEY;
    const bad = [
      ['text that is no key', 'definitely-not-a-key'],
      ['an RSA key', rsa],
      ['an empty key id', `:${UPDATE_KEY}`],
      // The gateway would drop the bad entry and trust one key fewer; the build refuses the value.
      ['a bad entry next to a good one', `ok:${UPDATE_KEY} typo:${UPDATE_KEY.slice(0, 40)}`],
      ['a bad entry after a comma', `ok:${UPDATE_KEY},typo:${UPDATE_KEY.slice(0, 40)}`],
      // The whole line pasted from a .env, or a quoted value: the key id would be garbage and
      // the gateway would refuse every update.
      ['a NAME= prefix', `UPDATE_TRUSTED_PUBLIC_KEY=k1:${UPDATE_KEY}`],
      ['a quoted value', `"k1:${UPDATE_KEY}"`],
      ['a single-quoted bare key', `'${UPDATE_KEY}'`],
      // The gateway keeps one key per id and silently drops the earlier one.
      ['the same id twice', `k1:${UPDATE_KEY},k1:${spki('ed25519')}`],
      ['two bare keys', `${UPDATE_KEY} ${spki('ed25519')}`],
      // configure.js refuses a line break in a .env value, so the till would fail after the build.
      ['a line break between keys', `k1:${UPDATE_KEY}\nk2:${spki('ed25519')}`],
      ['a key id with a space-free but illegal character', `k 1!:${UPDATE_KEY}`],
      ['a key id that starts with a dot', `.k1:${UPDATE_KEY}`],
      ['a key id of 65 characters', `${'a'.repeat(65)}:${UPDATE_KEY}`],
    ];
    for (const [, value] of bad) {
      let message = '';
      try {
        readInputs({ ...production, UGPOS_UPDATE_TRUSTED_PUBLIC_KEY: value });
      } catch (err) {
        message = String(err.message);
      }
      expect(message).toMatch(/UGPOS_UPDATE_TRUSTED_PUBLIC_KEY is not usable/);
      expect(message).not.toContain(value);
    }
    // 15 s: 14 cases each parse a key; on a loaded CI runner this passed 5 s only by luck.
  }, 15_000);

  it('keeps the key id rule of keygen.mjs and agrees with the gateway parser', () => {
    const keygen = readFileSync(new URL('./signing/keygen.mjs', import.meta.url), 'utf8');
    const rule = keygen.match(/const KEY_ID_RE = (\/.*\/);/)?.[1];
    expect(rule).toBe('/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/');
    // Whatever the build accepts, parseTrustedKeys must keep every entry; whatever it would drop
    // or merge, the build must refuse. Same verdict over a table of shapes.
    const a = UPDATE_KEY;
    const b = KEY_B;
    const shapes = [
      a,
      `k1:${a}`,
      `k1:${a},k2:${b}`,
      `k1:${a} ${b}`.replace(` ${b}`, ` k2:${b}`),
      `${a} k2:${b}`,
      `k1:${a},k1:${b}`,
      `${a} ${b}`,
      `"k1:${a}"`,
      `UPDATE_TRUSTED_PUBLIC_KEY=${a}`,
      `k1:${a.slice(0, 40)}`,
      `k1:${RSA_KEY}`,
      `:${a}`,
      `k1:${a}\nk2:${b}`,
    ];
    for (const value of shapes) {
      const parts = value.split(/[\s,]+/).filter(Boolean);
      // A kept key whose id is garbage (quotes, NAME=) is as good as dropped: no manifest names it.
      const idsOk = parts.every(
        (p) => !p.includes(':') || /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(p.split(':')[0])
      );
      const gatewayKeepsAll =
        parts.length > 0 &&
        idsOk &&
        !/[\r\n]/.test(value) &&
        parseTrustedKeys(value).size === parts.length;
      expect(
        updateKeyProblem(value) === null,
        `verdict for a ${value.length}-character value`
      ).toBe(gatewayKeepsAll);
    }
  });

  it('accepts the rotation form, several keys and a bare key', () => {
    const second = spki('ed25519');
    for (const value of [
      `k1:${UPDATE_KEY}`,
      `k1:${UPDATE_KEY},k2:${second}`,
      `k1:${UPDATE_KEY} ${second}`,
    ]) {
      expect(
        readInputs({ ...production, UGPOS_UPDATE_TRUSTED_PUBLIC_KEY: value }).defaults
          .UPDATE_TRUSTED_PUBLIC_KEY
      ).toBe(value);
    }
  });

  it('a staging build without these still only warns', () => {
    const inputs = readInputs({ ...required });
    expect(inputs.missing.join('\n')).toMatch(/UGPOS_UPDATE_TRUSTED_PUBLIC_KEY: nije zadat/);
    // ...and a staging build does not read a key it cannot use either: nothing is refused there.
    expect(() =>
      readInputs({ ...required, UGPOS_UPDATE_TRUSTED_PUBLIC_KEY: 'not-checked-in-staging' })
    ).not.toThrow();
  });
});

describe('verifyStage', () => {
  it('names every missing required file', () => {
    const app = join(tempDir(), 'app');
    mkdirSync(app);
    const problems = verifyStage(app);
    for (const file of [
      'dist/boot.js',
      'dist/main.js',
      'dist/database/schema.sql',
      'dist/installer/configure.js',
      'node_modules/better-sqlite3/build/Release/better_sqlite3.node',
      'web/pos/index.html',
      'web/kds/index.html',
      '../node/node.exe',
      '../service/UgostiteljskiPOS-Gateway.exe',
      '../preflight/installer/preflight.js',
    ]) {
      expect(problems).toContain(`missing: ${file}`);
    }

    // Once present, a file is no longer named.
    for (const file of REQUIRED_STAGE_FILES) {
      mkdirSync(dirname(join(app, file)), { recursive: true });
      writeFileSync(join(app, file), '');
    }
    expect(verifyStage(app)).toEqual([]);
  });

  it('rejects a junction or symlink under node_modules', () => {
    const stage = tempDir();
    const app = join(stage, 'app');
    for (const file of REQUIRED_STAGE_FILES) {
      mkdirSync(dirname(join(app, file)), { recursive: true });
      writeFileSync(join(app, file), '');
    }
    mkdirSync(join(stage, 'elsewhere'));
    mkdirSync(join(app, 'node_modules', '@scope'), { recursive: true });
    symlinkSync(
      join(stage, 'elsewhere'),
      join(app, 'node_modules', '@scope', 'linked'),
      'junction'
    );
    expect(verifyStage(app)).toEqual(['link under node_modules: node_modules/@scope/linked']);
  });
});

describe('isccArgs', () => {
  const base = {
    version: '0.1.0',
    cloudApiUrl: 'http://c.test',
    adminWebUrl: 'http://a.test',
    stageDir: 'C:\\o u t\\stage',
  };

  it('is unsigned by default', () => {
    const args = isccArgs(base);
    expect(args).toEqual([
      '/DAppVersion=0.1.0',
      '/DCloudApiUrl=http://c.test',
      '/DAdminWebUrl=http://a.test',
      '/DStageDir=C:\\o u t\\stage',
      '/OC:\\o u t',
    ]);
    expect(args.join(' ')).not.toMatch(/\/S|SignToolName/);
  });

  it('adds /Sugpos=<cmd> and /DSignToolName=ugpos only with UGPOS_SIGN_COMMAND', () => {
    const args = isccArgs({ ...base, signCommand: 'signtool sign /a $f' });
    expect(args).toContain('/Sugpos=signtool sign /a $f');
    expect(args).toContain('/DSignToolName=ugpos');
    expect(isccArgs({ ...base, signCommand: '' })).toEqual(isccArgs(base));
  });
});

describe('cache files', () => {
  it('cached Node zip with a wrong hash fails with expected and actual hashes', () => {
    const file = join(tempDir(), 'node-v24.22.3-win-x64.zip');
    writeFileSync(file, 'abc');
    const actual = sha256File(file);
    expect(actual).toBe('ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');
    const expected = 'e612af99f626ab415ea225af6bce5c971feb448cb5cae250bb1c3fa50c5f7d9f';
    expect(() => checkCachedFile(file, expected)).toThrow(
      new RegExp(`${expected}[\\s\\S]*${actual}`)
    );
    expect(() => checkCachedFile(file, actual)).not.toThrow();
    expect(() => checkCachedFile(join(dirname(file), 'absent.zip'), expected)).toThrow(/Task 0/);
  });
});

function pkg(root, rel, manifest = {}) {
  const dir = join(root, ...rel.split('/'));
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    join(dir, 'package.json'),
    JSON.stringify({ name: rel, version: '1.0.0', ...manifest })
  );
  writeFileSync(join(dir, 'index.js'), '');
}

describe('copyProductionClosure', () => {
  // ws/ is the scratch workspace: the gateway at ws/apps/site-gateway, @pos/config (manifest only)
  // at ws/packages/config. The stage is app/node_modules.
  function layout() {
    const root = tempDir();
    const ws = join(root, 'ws');
    const gw = join(ws, 'apps', 'site-gateway');
    const cfg = join(ws, 'packages', 'config');
    mkdirSync(gw, { recursive: true });
    mkdirSync(cfg, { recursive: true });
    const app = join(root, 'app');
    const dest = join(app, 'node_modules');
    mkdirSync(join(dest, '@pos', 'config'), { recursive: true });
    writeFileSync(join(dest, '@pos', 'config', 'package.json'), '{}'); // the caller's real copy
    const run = (appManifest, configManifest = {}) =>
      copyProductionClosure({
        wsRoot: ws,
        destModules: dest,
        app: { srcDir: gw, manifest: appManifest },
        local: [{ name: '@pos/config', srcDir: cfg, manifest: configManifest }],
      });
    return { ws, gw, cfg, dest, run };
  }
  // What Node would load for `require(name)` from the staged package at dest/node_modules/<fromRel>.
  const loads = (dest, fromRel, name) => {
    for (
      let dir = join(dest, ...fromRel.split('/'));
      dir.length > dest.length;
      dir = dirname(dir)
    ) {
      const manifest = join(dir, 'node_modules', ...name.split('/'), 'package.json');
      if (existsSync(manifest)) return JSON.parse(readFileSync(manifest, 'utf8')).version;
    }
    return JSON.parse(readFileSync(join(dest, ...name.split('/'), 'package.json'), 'utf8')).version;
  };
  const versionIn = (dest, rel) =>
    JSON.parse(readFileSync(join(dest, ...rel.split('/'), 'package.json'), 'utf8')).version;

  it('copies the production closure, keeps nested versions, and leaves dev-only packages out', () => {
    const { ws, dest, run } = layout();
    const nm = join(ws, 'node_modules');
    pkg(nm, 'a', { dependencies: { b: '1', c: '1' }, optionalDependencies: { gone: '1' } });
    pkg(nm, 'b', { dependencies: { c: '2' } });
    pkg(nm, 'b/node_modules/c', { version: '2.0.0' });
    pkg(nm, 'c');
    pkg(nm, 'dev-only', { dependencies: { c: '1' } });
    const copied = run({ dependencies: { a: '1' }, devDependencies: { 'dev-only': '1' } });
    expect(copied).toHaveLength(4); // a, b, and the two c instances
    expect(loads(dest, 'b', 'c')).toBe('2.0.0');
    expect(loads(dest, 'a', 'c')).toBe('1.0.0');
    expect(existsSync(join(dest, 'dev-only'))).toBe(false);
    // a nested node_modules is only copied when something resolves into it
    expect(existsSync(join(dest, 'c', 'node_modules'))).toBe(false);
  });

  it('leaves type declarations and source maps out of the stage but keeps runtime files', () => {
    const { ws, dest, run } = layout();
    const nm = join(ws, 'node_modules');
    pkg(nm, 'a');
    for (const file of ['a.d.ts', 'a.d.mts', 'a.js.map', 'dist-types/x.js', 'dist-es/x.js']) {
      mkdirSync(dirname(join(nm, 'a', file)), { recursive: true });
      writeFileSync(join(nm, 'a', file), '');
    }
    run({ dependencies: { a: '1' } });
    for (const gone of ['a.d.ts', 'a.d.mts', 'a.js.map', 'dist-types']) {
      expect(existsSync(join(dest, 'a', gone))).toBe(false);
    }
    expect(existsSync(join(dest, 'a', 'dist-es', 'x.js'))).toBe(true);
    expect(existsSync(join(dest, 'a', 'index.js'))).toBe(true);
  });

  it('verifyStage names a path longer than the Inno and Windows limit', () => {
    const app = join(tempDir(), 'app');
    const deep = join(app, 'node_modules', 'x'.repeat(MAX_STAGE_RELATIVE_PATH));
    mkdirSync(deep, { recursive: true });
    expect(verifyStage(app).some((p) => p.startsWith('path too long'))).toBe(true);
    const shallow = join(tempDir(), 'app');
    mkdirSync(join(shallow, 'node_modules', 'x'.repeat(100)), { recursive: true });
    expect(verifyStage(shallow).some((p) => p.startsWith('path too long'))).toBe(false);
  });

  it('ships the gateway own version of a package, not the one hoisted to the workspace root', () => {
    const { ws, gw, dest, run } = layout();
    // pnpm hoisted layout: the gateway needs typebox 0.34 and uuid 11, a library uses the 0.27 / 8.
    pkg(join(gw, 'node_modules'), 'uuid', { version: '11.1.1' });
    pkg(join(gw, 'node_modules'), '@sinclair/typebox', { version: '0.34.52' });
    pkg(join(ws, 'node_modules'), 'uuid', { version: '8.3.2' });
    pkg(join(ws, 'node_modules'), '@sinclair/typebox', { version: '0.27.12' });
    pkg(join(ws, 'node_modules'), 'lib', {
      dependencies: { uuid: '8', '@sinclair/typebox': '0.27' },
    });
    run({ dependencies: { uuid: '11', '@sinclair/typebox': '0.34', lib: '1' } });
    expect(versionIn(dest, 'uuid')).toBe('11.1.1');
    expect(versionIn(dest, '@sinclair/typebox')).toBe('0.34.52');
    // lib keeps resolving the workspace-root versions, nested under itself
    expect(versionIn(dest, 'lib/node_modules/uuid')).toBe('8.3.2');
    expect(versionIn(dest, 'lib/node_modules/@sinclair/typebox')).toBe('0.27.12');
  });

  it('reuses a slot holding the same instance instead of nesting a second copy', () => {
    const { ws, dest, run } = layout();
    pkg(join(ws, 'node_modules'), 'shared');
    pkg(join(ws, 'node_modules'), 'x', { dependencies: { shared: '1' } });
    pkg(join(ws, 'node_modules'), 'y', { dependencies: { shared: '1' } });
    const copied = run({ dependencies: { x: '1', y: '1' } });
    expect(copied).toEqual(['shared', 'x', 'y']);
    expect(existsSync(join(dest, 'x', 'node_modules'))).toBe(false);
  });

  it('copies the dependencies of the hand-copied @pos/config, as a real folder', () => {
    const { ws, cfg, dest, run } = layout();
    pkg(join(ws, 'node_modules'), 'zod', { version: '3.23.8' });
    pkg(join(ws, 'node_modules'), '@aws-sdk/client-ssm', { dependencies: { zod: '3' } });
    const copied = run(
      { dependencies: { '@pos/config': 'workspace:*' } },
      { dependencies: { zod: '3', '@aws-sdk/client-ssm': '3' } }
    );
    expect(copied).toEqual(['@aws-sdk/client-ssm', 'zod']);
    expect(versionIn(dest, 'zod')).toBe('3.23.8');
    expect(lstatSync(join(dest, '@pos', 'config')).isSymbolicLink()).toBe(false);
    expect(existsSync(cfg)).toBe(true);
  });

  it('nests @pos/config own dependency when the app level holds another version of it', () => {
    const { ws, gw, cfg, dest, run } = layout();
    pkg(join(gw, 'node_modules'), 'zod', { version: '4.0.0' }); // the gateway's own zod
    pkg(join(cfg, 'node_modules'), 'zod', { version: '3.23.8' }); // config's own zod
    pkg(join(ws, 'node_modules'), 'zod', { version: '3.0.0' }); // nobody asks for this one
    run({ dependencies: { zod: '4' } }, { dependencies: { zod: '3' } });
    expect(versionIn(dest, 'zod')).toBe('4.0.0');
    expect(versionIn(dest, '@pos/config/node_modules/zod')).toBe('3.23.8');
  });

  it('nests deeper conflicts under the requirer', () => {
    const { ws, dest, run } = layout();
    const nm = join(ws, 'node_modules');
    pkg(nm, 'a', { dependencies: { c: '1', d: '1', b: '1' } });
    pkg(nm, 'c', { version: '1.0.0' });
    pkg(nm, 'b', { dependencies: { c: '2' } });
    pkg(nm, 'b/node_modules/c', { version: '2.0.0', dependencies: { d: '1' } });
    pkg(nm, 'b/node_modules/c/node_modules/d', { version: '5.0.0' });
    pkg(nm, 'd', { version: '1.0.0' });
    const copied = run({ dependencies: { a: '1' } });
    expect(copied).toHaveLength(6); // a, b, two c, two d (c and d are copied first, so they hold the top level)
    expect(loads(dest, 'a', 'c')).toBe('1.0.0');
    expect(loads(dest, 'b', 'c')).toBe('2.0.0');
    expect(loads(dest, 'b/node_modules/c', 'd')).toBe('5.0.0');
    expect(loads(dest, 'a', 'd')).toBe('1.0.0');
  });

  it('fails loudly on a missing required dependency and tolerates a missing optional one', () => {
    const { ws, run } = layout();
    pkg(join(ws, 'node_modules'), 'a', {
      dependencies: { missing: '1' },
      optionalDependencies: { gone: '1' },
    });
    expect(() => run({ dependencies: { a: '1' } })).toThrow(
      /missing not found from node_modules\/a/
    );
    const other = layout();
    pkg(join(other.ws, 'node_modules'), 'b', { optionalDependencies: { gone: '1' } });
    expect(other.run({ dependencies: { b: '1' } })).toEqual(['b']);
    expect(() => other.run({ dependencies: { absent: '1' } })).toThrow(/absent not found/);
    expect(() => other.run({}, { dependencies: { zod: '3' } })).toThrow(/zod not found/);
  });

  it('refuses a layout where Node would load another instance than the scratch install does', () => {
    const { ws, gw, dest, run } = layout();
    const nm = join(ws, 'node_modules');
    // app has its own r; b needs the workspace-root r (nested under b in the stage). That r needs
    // c from the root, but b brings its own c, which would then shadow it for r.
    pkg(join(gw, 'node_modules'), 'r', { version: '1.0.0' });
    pkg(nm, 'r', { version: '2.0.0', dependencies: { c: '1' } });
    pkg(nm, 'c', { version: '1.0.0' });
    pkg(nm, 'b', { dependencies: { r: '2', c: '2' } });
    pkg(nm, 'b/node_modules/c', { version: '2.0.0' });
    expect(() => run({ dependencies: { r: '1', b: '1' } })).toThrow(/would load a different c/);
    expect(existsSync(dest)).toBe(true);
  });
});

describe('findUnresolvedImports', () => {
  function stage(files, packages = {}) {
    const root = tempDir();
    const app = join(root, 'app');
    for (const [file, source] of Object.entries(files)) {
      mkdirSync(dirname(join(app, file)), { recursive: true });
      writeFileSync(join(app, file), source);
    }
    for (const [rel, manifest] of Object.entries(packages))
      pkg(join(app, 'node_modules'), rel, manifest);
    return { root, app };
  }

  it('reports every kind of bare import that does not resolve, with the importing file', () => {
    const { app } = stage({
      'dist/a.js': [
        "import fastify from 'fastify';",
        "import 'side-effect';",
        "export * from 'reexport';",
        "const lazy = await import('lazy');",
        "const cjs = require('cjs-pkg');",
        "import { x } from '@scope/name/deep/file.js';",
      ].join('\n'),
    });
    expect(findUnresolvedImports(app)).toEqual([
      '@scope/name/deep/file.js (from dist/a.js)',
      'cjs-pkg (from dist/a.js)',
      'fastify (from dist/a.js)',
      'lazy (from dist/a.js)',
      'reexport (from dist/a.js)',
      'side-effect (from dist/a.js)',
    ]);
  });

  it('accepts what resolves, understands exports, and skips relative, node: and builtin imports', () => {
    const { app } = stage(
      {
        'dist/sub/b.js': [
          "import { a } from './a.js';",
          "import fs from 'node:fs';",
          "import { readFile } from 'fs/promises';",
          "import path from 'path';",
          "import fastify from 'fastify';",
          "import { x } from '@scope/name/feature';",
          "import { y } from 'pino/file';",
        ].join('\n'),
      },
      {
        fastify: {},
        '@scope/name': { exports: { '.': './i.js', './feature': './f.js' } },
        pino: { exports: { '.': './pino.js', './file': './file.js' } },
      }
    );
    expect(findUnresolvedImports(app)).toEqual([]);

    const bad = stage(
      { 'dist/c.js': "import { x } from '@scope/name/private';\nimport z from 'pino/nope';" },
      {
        '@scope/name': { exports: { '.': './i.js', './feature': './f.js' } },
        pino: { exports: { './*.js': './x/*.js', '.': './p.js' } },
      }
    );
    expect(findUnresolvedImports(bad.app)).toEqual([
      '@scope/name/private (from dist/c.js)',
      'pino/nope (from dist/c.js)',
    ]);
    const pattern = stage(
      { 'dist/d.js': "import z from 'pino/thing.js';" },
      { pino: { exports: { './*.js': './x/*.js' } } }
    );
    expect(findUnresolvedImports(pattern.app)).toEqual([]);
  });

  it('resolves from the importing file upwards inside the stage only', () => {
    const { root, app } = stage({
      'dist/e.js': "import 'outside';\nimport 'nested';",
      'node_modules/holder/index.js': '',
    });
    // a node_modules ABOVE the stage must not hide a missing package
    pkg(join(root, 'node_modules'), 'outside');
    expect(findUnresolvedImports(app)).toEqual([
      'nested (from dist/e.js)',
      'outside (from dist/e.js)',
    ]);
  });

  it('scans the dist of the hand-copied @pos/config too', () => {
    const { app } = stage({
      'dist/main.js': '',
      'node_modules/@pos/config/dist/env.js': "import { z } from 'zod';",
    });
    expect(findUnresolvedImports(app)).toEqual(['zod (from node_modules/@pos/config/dist/env.js)']);
    pkg(join(app, 'node_modules'), 'zod');
    expect(findUnresolvedImports(app)).toEqual([]);
  });

  it('lets only the named allowlist through (node-windows), nothing else', () => {
    const { app } = stage({
      'dist/update/u.js':
        "const nw = await import('node-windows');\nawait import('other-dev-dep');",
    });
    expect(findUnresolvedImports(app)).toEqual(['other-dev-dep (from dist/update/u.js)']);
    expect(findUnresolvedImports(app, [])).toEqual([
      'node-windows (from dist/update/u.js)',
      'other-dev-dep (from dist/update/u.js)',
    ]);
  });

  it('ignores prose in comments and strings that are not imports', () => {
    const { app } = stage({
      'dist/f.js': [
        '/**',
        " * switching from 'mock' to 'http'",
        ' */',
        "    // revoked from 'unknown'",
        "const msg = 'ok';",
      ].join('\n'),
    });
    expect(findUnresolvedImports(app)).toEqual([]);
  });

  it('normalises specifiers to the package name', () => {
    expect(packageNameOf('@scope/name/sub/x')).toBe('@scope/name');
    expect(packageNameOf('name/sub')).toBe('name');
    expect(packageNameOf('name')).toBe('name');
  });
});

describe('startup smoke script', () => {
  // A stand-in for the shipped dist: createDatabase opens a real SQLite file and "migrates" it with
  // the behaviour each test asks for, so the script is judged on what it catches, not on a mock
  // that answers whatever it is asked. better-sqlite3 is shimmed from this repo's copy.
  function run({ migrate, upgrade = true, schemaVersion = 34 }) {
    const dir = tempDir();
    mkdirSync(join(dir, 'node_modules', 'better-sqlite3'), { recursive: true });
    const real = createRequire(import.meta.url).resolve('better-sqlite3');
    writeFileSync(
      join(dir, 'node_modules', 'better-sqlite3', 'index.js'),
      `module.exports = require(${JSON.stringify(real)});`
    );
    writeFileSync(
      join(dir, 'node_modules', 'better-sqlite3', 'package.json'),
      '{"main":"index.js"}'
    );
    // The shipped dist is ES modules; the folder says so for the stand-in too.
    writeFileSync(join(dir, 'package.json'), '{"type":"module"}');
    writeFileSync(join(dir, 'migrate.js'), `export const SCHEMA_VERSION = ${schemaVersion};`);
    writeFileSync(
      join(dir, 'connection.js'),
      `import { createRequire } from 'node:module';
       const Database = createRequire(import.meta.url)('better-sqlite3');
       export const createDatabase = (config) => {
         const db = new Database(config.filename);
         const known = db.prepare("select count(*) as n from sqlite_master where name = 'schema_version'").get().n;
         if (!known) db.exec(${JSON.stringify(TABLES)});
         const current = db.prepare('select max(version) as v from schema_version').get().v ?? 0;
         ${migrate}
         return db;
       };`
    );
    // The v30 stand-in: what the fixture creates, minus the version row the script inserts.
    writeFileSync(join(dir, 'old.sql'), TABLES);
    return spawnSync(
      process.execPath,
      [
        '--input-type=module',
        '-e',
        STARTUP_SMOKE,
        pathToFileURL(join(dir, 'connection.js')).href,
        join(dir, 'gateway.db'),
        ...(upgrade ? [join(dir, 'upgrade.db'), join(dir, 'old.sql')] : []),
      ],
      { encoding: 'utf8' }
    );
  }
  const TABLES =
    'create table if not exists schema_version (version integer primary key); create table if not exists local_config (key text primary key, value text);';
  const GOOD =
    "if (current < 34) { db.prepare('delete from schema_version').run(); db.prepare('insert into schema_version (version) values (34)').run(); }";

  it("passes when a new and an upgraded database both reach the code's version and keep their data", () => {
    const result = run({ migrate: GOOD });
    expect(result.stderr).toBe('');
    expect(result.status).toBe(0);
    expect(result.stdout).toMatch(/startup smoke ok: 2 tables, schema 34/);
    expect(result.stdout).toMatch(/upgrade smoke ok: v30 -> v34, data kept/);
  });

  it('fails when a new database stops short of the version the code claims', () => {
    const result = run({ migrate: GOOD, schemaVersion: 36 });
    expect(result.status).not.toBe(0);
    expect(result.stderr).toMatch(/new database reached schema 34, the code says 36/);
  });

  it('fails when nothing was created, or the module cannot load', () => {
    const empty = run({
      migrate: "db.exec('drop table schema_version; drop table local_config;');",
    });
    expect(empty.status).not.toBe(0);
    const dir = tempDir();
    writeFileSync(join(dir, 'connection.js'), "import 'nowhere-at-all';");
    const missing = spawnSync(
      process.execPath,
      [
        '--input-type=module',
        '-e',
        STARTUP_SMOKE,
        pathToFileURL(join(dir, 'connection.js')).href,
        join(dir, 'g.db'),
      ],
      { encoding: 'utf8' }
    );
    expect(missing.status).not.toBe(0);
  });

  it('fails when an upgrade leaves the old database behind (only a new one is migrated)', () => {
    // A migration that only knows the empty case: a database that already has a version is skipped.
    const result = run({
      migrate:
        "if (current === 0) db.prepare('insert into schema_version (version) values (34)').run();",
    });
    expect(result.status).not.toBe(0);
    expect(result.stderr).toMatch(/upgrading a v30 database reached schema 30, the code says 34/);
  });

  it('fails when an upgrade loses the data in the old database', () => {
    const result = run({
      migrate: `${GOOD} if (current === 30) db.prepare('delete from local_config').run();`,
    });
    expect(result.status).not.toBe(0);
    expect(result.stderr).toMatch(/lost its data/);
  });

  it('fails when an upgrade leaves two version rows', () => {
    const result = run({
      migrate:
        "if (current < 34) db.prepare('insert into schema_version (version) values (34)').run();",
    });
    expect(result.status).not.toBe(0);
    expect(result.stderr).toMatch(/schema_version rows, not 1/);
  });

  it('still checks a new database when no upgrade fixture is given', () => {
    const result = run({ migrate: GOOD, upgrade: false });
    expect(result.status).toBe(0);
    expect(result.stdout).not.toMatch(/upgrade smoke/);
  });
});

describe('prebuilt pin, workspace cache key and ISCC version', () => {
  it('checkPrebuilt names expected and actual hashes, and a version mismatch', () => {
    const file = join(tempDir(), 'better_sqlite3.node');
    writeFileSync(file, 'abc');
    const sha256 = sha256File(file);
    expect(() => checkPrebuilt(file, { version: '12.11.1', sha256 }, '12.11.1')).not.toThrow();
    expect(() =>
      checkPrebuilt(file, { version: '12.11.1', sha256: 'f'.repeat(64) }, '12.11.1')
    ).toThrow(new RegExp(`${'f'.repeat(64)}[\\s\\S]*${sha256}`));
    expect(() => checkPrebuilt(file, { version: '12.11.1', sha256 }, '12.12.0')).toThrow(
      /12\.12\.0.*pins 12\.11\.1/
    );
  });

  it('the cache key changes with every input and a workspace without node_modules is stale', () => {
    const dir = tempDir();
    const files = ['a', 'b'].map((name) => {
      writeFileSync(join(dir, name), name);
      return join(dir, name);
    });
    const key = workspaceCacheKey(files, ['pnpm 11.21.0']);
    expect(workspaceCacheKey(files, ['pnpm 11.21.0'])).toBe(key);
    expect(workspaceCacheKey(files, ['pnpm 11.22.0'])).not.toBe(key);
    writeFileSync(files[1], 'changed');
    expect(workspaceCacheKey(files, ['pnpm 11.21.0'])).not.toBe(key);
    // content moving between files must not collide
    writeFileSync(files[0], 'ab');
    writeFileSync(files[1], '');
    const moved = workspaceCacheKey(files);
    writeFileSync(files[0], 'a');
    writeFileSync(files[1], 'b');
    expect(workspaceCacheKey(files)).not.toBe(moved);

    const ws = join(dir, 'ws');
    mkdirSync(ws);
    writeFileSync(join(ws, '.cache-key'), key);
    expect(workspaceIsFresh(ws, key)).toBe(false); // marker without node_modules
    mkdirSync(join(ws, 'node_modules'));
    expect(workspaceIsFresh(ws, key)).toBe(true);
    expect(workspaceIsFresh(ws, 'other')).toBe(false);
  });

  it('reads the ISCC engine version and compares it with the minimum', () => {
    expect(
      parseIsccVersion(
        'Inno Setup 6 Command-Line Compiler\r\nCompiler engine version: Inno Setup 6.7.4\r\n'
      )
    ).toBe('6.7.4');
    expect(parseIsccVersion('Inno Setup 6 Command-Line Compiler')).toBeNull();
    expect(versionAtLeast('6.7.4', '6.4')).toBe(true);
    expect(versionAtLeast('6.4', '6.4')).toBe(true);
    expect(versionAtLeast('6.3.9', '6.4')).toBe(false);
    expect(versionAtLeast('5.9', '6.4')).toBe(false);
    expect(versionAtLeast('6.10', '6.9')).toBe(true);
  });
});

describe('buildUpdateBundle', () => {
  function fixtureStage(version = '1.2.3') {
    const stage = tempDir();
    const app = join(stage, 'app');
    mkdirSync(join(app, 'dist'), { recursive: true });
    mkdirSync(join(app, 'node_modules', 'x'), { recursive: true });
    mkdirSync(join(app, 'web', 'pos'), { recursive: true });
    writeFileSync(join(app, 'package.json'), JSON.stringify({ name: 'gw', version }));
    writeFileSync(join(app, 'dist', 'main.js'), 'console.log(1)');
    writeFileSync(join(app, 'node_modules', 'x', 'index.js'), 'x');
    writeFileSync(join(app, 'web', 'pos', 'index.html'), '<html>');
    writeFileSync(join(app, 'installer-defaults.json'), '{"CLOUD_API_URL":"http://secret"}');
    return { app, out: join(stage, 'out', 'update') };
  }

  it('zips stage/app without installer-defaults.json and writes an unsigned manifest', () => {
    const { app, out } = fixtureStage();
    const result = buildUpdateBundle({
      appDir: app,
      outDir: out,
      version: '1.2.3',
      nodeAbi: '137',
    });

    const zip = new AdmZip(result.zipPath);
    const names = zip.getEntries().map((e) => e.entryName);
    expect(names).toEqual(
      expect.arrayContaining([
        'package.json',
        'dist/main.js',
        'node_modules/x/index.js',
        'web/pos/index.html',
      ])
    );
    expect(names).not.toContain('installer-defaults.json');

    const bytes = readFileSync(result.zipPath);
    const sha = sha256File(result.zipPath);
    expect(readFileSync(`${result.zipPath}.sha256`, 'utf8')).toContain(sha);
    const manifest = JSON.parse(readFileSync(result.manifestPath, 'utf8'));
    expect(manifest).toMatchObject({
      version: '1.2.3',
      bundleSha256: sha,
      bundleBytes: bytes.length,
      nodeAbi: '137',
      unsigned: true,
    });
    expect(manifest.signature).toBeUndefined();
    expect(result.zipPath.endsWith('bundle-1.2.3.zip')).toBe(true);
  });

  it('refuses when the zip carries another package.json version than the manifest', () => {
    const { app, out } = fixtureStage('1.2.3');
    expect(() =>
      buildUpdateBundle({ appDir: app, outDir: out, version: '9.9.9', nodeAbi: '137' })
    ).toThrow(/1\.2\.3.*9\.9\.9|9\.9\.9.*1\.2\.3/);
    expect(existsSync(join(out, 'manifest.unsigned.json'))).toBe(false);
  });

  it('refuses a stage that fails the path-length guard', () => {
    const { app, out } = fixtureStage();
    let deep = join(app, 'node_modules', 'x');
    while (deep.length <= MAX_STAGE_PATH) deep = join(deep, 'd'.repeat(40));
    mkdirSync(deep, { recursive: true });
    expect(() =>
      buildUpdateBundle({ appDir: app, outDir: out, version: '1.2.3', nodeAbi: '137' })
    ).toThrow(/path too long/);
  });
});
