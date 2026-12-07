import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  checkCachedFile,
  copyProductionClosure,
  isccArgs,
  readInputs,
  REQUIRED_STAGE_FILES,
  sha256File,
  verifyStage,
} from './build.mjs';

const dirs = [];
function tempDir() {
  const dir = mkdtempSync(join(tmpdir(), 'gw-build-'));
  dirs.push(dir);
  return dir;
}
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const required = {
  UGPOS_CLOUD_API_URL: 'http://cloud.test:13000',
  UGPOS_ADMIN_WEB_URL: 'http://admin.test:13001/',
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
    const keyset = '{"keys":[{"kid":"a","x":"b"}]}';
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
    expect(JSON.stringify(inputs)).not.toContain('ALLOW_INSECURE');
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

    const withoutUrl = readInputs({ ...required, UGPOS_CENTRAL_ADMIN_ROOT_KEYSET: '{"keys":[]}' });
    expect(withoutUrl.missing.join('\n')).toMatch(/UGPOS_CENTRAL_ADMIN_URL/);
    expect(withoutUrl.missing.join('\n')).not.toMatch(/UGPOS_CENTRAL_ADMIN_URL \/ UGPOS/);
  });
});

describe('verifyStage', () => {
  it('names every missing required file', () => {
    const app = join(tempDir(), 'app');
    mkdirSync(app);
    const problems = verifyStage(app);
    for (const file of [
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

describe('copyProductionClosure', () => {
  function pkg(root, rel, manifest) {
    const dir = join(root, ...rel.split('/'));
    mkdirSync(dir, { recursive: true });
    writeFileSync(
      join(dir, 'package.json'),
      JSON.stringify({ name: rel, version: '1.0.0', ...manifest })
    );
    writeFileSync(join(dir, 'index.js'), '');
  }

  it('copies the production closure, keeps nested versions, and leaves dev-only packages out', () => {
    const src = join(tempDir(), 'node_modules');
    const dest = join(tempDir(), 'node_modules');
    pkg(src, 'a', { dependencies: { b: '1', c: '1' }, optionalDependencies: { gone: '1' } });
    pkg(src, 'b', { dependencies: { c: '2' } });
    pkg(src, 'b/node_modules/c', {});
    pkg(src, 'c', {});
    pkg(src, 'dev-only', { dependencies: { c: '1' } });
    const copied = copyProductionClosure(
      { dependencies: { a: '1' }, devDependencies: { 'dev-only': '1' } },
      src,
      dest
    );
    expect(copied).toEqual(['a', 'b', 'b/node_modules/c', 'c']);
    expect(existsSync(join(dest, 'b', 'node_modules', 'c', 'package.json'))).toBe(true);
    expect(existsSync(join(dest, 'dev-only'))).toBe(false);
    // a nested node_modules is only copied when something resolves into it
    expect(existsSync(join(dest, 'c', 'node_modules'))).toBe(false);
  });

  it('fails loudly when a required dependency is missing, and skips what the caller handles', () => {
    const src = join(tempDir(), 'node_modules');
    pkg(src, 'a', { dependencies: { missing: '1' } });
    expect(() =>
      copyProductionClosure({ dependencies: { a: '1' } }, src, join(tempDir(), 'nm'))
    ).toThrow(/missing not found from a/);
    expect(
      copyProductionClosure(
        { dependencies: { '@pos/config': 'workspace:*' } },
        src,
        join(tempDir(), 'nm'),
        ['@pos/config']
      )
    ).toEqual([]);
  });
});
