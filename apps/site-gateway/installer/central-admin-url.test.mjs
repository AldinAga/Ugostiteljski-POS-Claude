// The Centralni Admin address rules exist ONCE (src/installer/central-admin-url.ts). build.mjs,
// configure.js and Setup's check (check-central-admin-url.js) all call it; gateway.iss has no rules
// of its own. Everything here is pure and runs on every OS, so the Ubuntu CI covers it. The CLI
// tests of configure.js (configure.test.ts) are Windows-only; see "Manual check of the wizard"
// in the gateway README for what a Windows run adds.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { checkLine } from '../src/installer/check-central-admin-url.ts';
import {
  checkCentralAdminUrl,
  parseBuildEnv,
  parseInstallerDefaults,
} from '../src/installer/central-admin-url.js';
import { mergeEnv, prepareInstallEnv } from '../src/installer/configure.ts';
import { installerDefaultsJson, PREFLIGHT_DIST_FILES, readInputs } from './build.mjs';

// [address, production: normalized address or null, staging: normalized address or null, foreign in production]
const CASES = [
  // Accepted, and what is stored.
  ['https://admin.ald1n.com', 'https://admin.ald1n.com', 'https://admin.ald1n.com', false],
  ['https://admin.ald1n.com/', 'https://admin.ald1n.com', 'https://admin.ald1n.com', false],
  ['https://ADMIN.Ald1n.com', 'https://admin.ald1n.com', 'https://admin.ald1n.com', false],
  ['https://admin.ald1n.com.', 'https://admin.ald1n.com', 'https://admin.ald1n.com', false],
  ['https://admin.ald1n.com:443', 'https://admin.ald1n.com', 'https://admin.ald1n.com', false],
  [
    'https://admin.ald1n.com:8443',
    'https://admin.ald1n.com:8443',
    'https://admin.ald1n.com:8443',
    false,
  ],
  ['  https://admin.ald1n.com  ', 'https://admin.ald1n.com', 'https://admin.ald1n.com', false],
  ['https://ald1n.com', 'https://ald1n.com', 'https://ald1n.com', false],
  // Trust lies in the pinned key, not the domain: any public https host is allowed, with a warning.
  ['https://admin.example.rs', 'https://admin.example.rs', 'https://admin.example.rs', true],
  ['https://evil-ald1n.com', 'https://evil-ald1n.com', 'https://evil-ald1n.com', true],
  [
    'https://admin.ald1n.com.evil.com',
    'https://admin.ald1n.com.evil.com',
    'https://admin.ald1n.com.evil.com',
    true,
  ],
  // Staging rules: http and LAN hosts, the trailing dot is still dropped.
  ['http://admin.ald1n.com', null, 'http://admin.ald1n.com', false],
  ['http://admin.ald1n.com:80', null, 'http://admin.ald1n.com', false],
  ['http://192.168.1.199:3100', null, 'http://192.168.1.199:3100', false],
  ['https://admin.stg.ald1n.com', null, 'https://admin.stg.ald1n.com', false],
  ['https://admin.stg.ald1n.com.', null, 'https://admin.stg.ald1n.com', false],
  ['https://staging.ald1n.com', null, 'https://staging.ald1n.com', false],
  ['https://nas.local', null, 'https://nas.local', false],
  ['https://nas.local.', null, 'https://nas.local', false],
  ['https://nas.lan.', null, 'https://nas.lan', false],
  ['https://localhost', null, 'https://localhost', false],
  ['https://localhost.', null, 'https://localhost', false],
  ['https://admin', null, 'https://admin', false],
  ['https://203.0.113.7', null, 'https://203.0.113.7', false],
  ['https://10.0.0.5', null, 'https://10.0.0.5', false],
  ['https://192.168.1.199', null, 'https://192.168.1.199', false],
  ['https://127.0.0.1', null, 'https://127.0.0.1', false],
  ['https://127.1', null, 'https://127.0.0.1', false],
  ['https://[::1]', null, 'https://[::1]', false],
  ['https://sub.localhost', null, 'https://sub.localhost', false],
  ['https://printer.home.arpa', null, 'https://printer.home.arpa', false],
  ['https://admin.internal', null, 'https://admin.internal', false],
  // Never acceptable.
  ['https://a..ald1n.com', null, null, false],
  ['https://user:pw@admin.ald1n.com', null, null, false],
  ['https://admin.ald1n.com/api', null, null, false],
  ['https://admin.ald1n.com//', null, null, false],
  ['https://admin.ald1n.com/?x=1', null, null, false],
  ['https://admin.ald1n.com?', null, null, false],
  ['https://admin.ald1n.com/#x', null, null, false],
  ['https://admin.ald1n.com#', null, null, false],
  ['ftp://admin.ald1n.com', null, null, false],
  ['admin.ald1n.com', null, null, false],
  ['', null, null, false],
];

describe('checkCentralAdminUrl', () => {
  for (const [address, production, staging, foreign] of CASES) {
    it(`${JSON.stringify(address)}: production ${production}, staging ${staging}`, () => {
      const prod = checkCentralAdminUrl(address, 'production');
      expect(prod.ok ? prod.url : null).toBe(production);
      if (prod.ok) expect(prod.foreign).toBe(foreign);
      else expect(prod.problem).toEqual(expect.any(String));
      const stg = checkCentralAdminUrl(address, 'staging');
      expect(stg.ok ? stg.url : null).toBe(staging);
      // The foreign warning belongs to production; a staging build never asks.
      if (stg.ok) expect(stg.foreign).toBe(false);
    });
  }

  it('a production build accepts only https; the same address over http is a staging-only thing', () => {
    expect(checkCentralAdminUrl('http://admin.ald1n.com', 'production')).toMatchObject({
      ok: false,
      problem: expect.stringMatching(/https/),
    });
    expect(checkCentralAdminUrl('http://admin.ald1n.com', 'staging').ok).toBe(true);
  });

  it('a trailing-dot host is stored without the dot (Node TLS does not match one)', () => {
    expect(checkCentralAdminUrl('https://admin.ald1n.com.', 'production')).toMatchObject({
      url: 'https://admin.ald1n.com',
    });
  });
});

describe('the build environment is never a default', () => {
  it('parseBuildEnv takes exactly production or staging', () => {
    expect(parseBuildEnv('production')).toBe('production');
    expect(parseBuildEnv('staging')).toBe('staging');
    for (const bad of [undefined, '', 'prod', 'Production', 'dev']) {
      expect(() => parseBuildEnv(bad)).toThrow(/BUILD_ENV/);
    }
  });

  it('installer-defaults.json carries BUILD_ENV, and a file without it is refused', () => {
    const inputs = readInputs({
      UGPOS_CLOUD_API_URL: 'https://pos.ald1n.com',
      UGPOS_ADMIN_WEB_URL: 'https://pos.ald1n.com',
      UGPOS_BUILD_ENV: 'production',
      UGPOS_CENTRAL_ADMIN_URL: 'https://admin.ald1n.com',
    });
    const text = installerDefaultsJson(inputs);
    expect(JSON.parse(text)).toMatchObject({
      BUILD_ENV: 'production',
      CENTRAL_ADMIN_URL: 'https://admin.ald1n.com',
    });
    const parsed = parseInstallerDefaults(text);
    expect(parsed.buildEnv).toBe('production');
    // BUILD_ENV is not an .env key: it must not reach mergeEnv.
    expect(parsed.env).not.toHaveProperty('BUILD_ENV');
    expect(() => parseInstallerDefaults('{"CLOUD_API_URL":"https://x.example.rs"}')).toThrow(
      /BUILD_ENV/
    );
    expect(() => parseInstallerDefaults('{"BUILD_ENV":"prod"}')).toThrow(/BUILD_ENV/);
    expect(() => parseInstallerDefaults('[]')).toThrow();
  });
});

describe('prepareInstallEnv (what configure.js decides before it touches the machine)', () => {
  const paths = { root: 'C:\\Gateway', version: '1.4.0' };
  const defaults = (buildEnv, extra = {}) =>
    JSON.stringify({ BUILD_ENV: buildEnv, CLOUD_API_URL: 'https://pos.ald1n.com', ...extra });
  const valueOf = (text, key) =>
    text
      .split(/\r?\n/)
      .filter((line) => line.startsWith(`${key}=`))
      .map((line) => line.slice(key.length + 1));

  it('a production Setup (from installer-defaults.json alone) accepts only https', () => {
    const prod = prepareInstallEnv(defaults('production'), 'http://admin.ald1n.com', '', paths);
    expect(prod).toMatchObject({ ok: false, problem: expect.stringMatching(/https/) });
    const staging = prepareInstallEnv(defaults('staging'), 'http://admin.ald1n.com', '', paths);
    expect(staging.ok).toBe(true);
  });

  it('a production Setup refuses an IP, localhost and a path, and names the typed address', () => {
    for (const bad of ['https://10.0.0.5', 'https://localhost', 'https://admin.ald1n.com/x']) {
      const result = prepareInstallEnv(defaults('production'), bad, '', paths);
      expect(result.ok).toBe(false);
      expect(result.problem).toContain(bad);
      expect(result.problem).toMatch(/^Adresa Centralnog Admina /);
    }
  });

  it('writes the normalized address over the one in .env and the build default, once', () => {
    const result = prepareInstallEnv(
      defaults('production', { CENTRAL_ADMIN_URL: 'https://baked.ald1n.com' }),
      ' https://Admin.ald1n.com./ ',
      'CENTRAL_ADMIN_URL=https://old.ald1n.com\nOWNER=1\n',
      paths
    );
    expect(result.ok).toBe(true);
    expect(valueOf(result.envText, 'CENTRAL_ADMIN_URL')).toEqual(['https://admin.ald1n.com']);
    expect(result.envText).toContain('OWNER=1');
    expect(result.envText).not.toContain('BUILD_ENV');
  });

  it('without an address from the wizard the .env value stays', () => {
    const result = prepareInstallEnv(
      defaults('production', { CENTRAL_ADMIN_URL: 'https://baked.ald1n.com' }),
      undefined,
      'CENTRAL_ADMIN_URL=https://old.ald1n.com\n',
      paths
    );
    expect(valueOf(result.envText, 'CENTRAL_ADMIN_URL')).toEqual(['https://old.ald1n.com']);
  });

  it('a defaults file without BUILD_ENV is an error, not a staging Setup', () => {
    expect(() =>
      prepareInstallEnv('{"CLOUD_API_URL":"https://x.example.rs"}', undefined, '', paths)
    ).toThrow(/BUILD_ENV/);
  });
});

describe('mergeEnv and the Centralni Admin address', () => {
  const paths = { root: 'C:\\Gateway', version: '1.4.0' };
  const valueOf = (text, key) =>
    text
      .split(/\r?\n/)
      .filter((line) => line.startsWith(`${key}=`))
      .map((line) => line.slice(key.length + 1));

  it('the address confirmed in the wizard replaces the one in .env, once', () => {
    const out = mergeEnv(
      'CENTRAL_ADMIN_URL=https://old.ald1n.com\nOWNER=1\n',
      { CENTRAL_ADMIN_URL: 'https://baked.ald1n.com' },
      paths,
      { centralAdminUrl: 'https://admin.ald1n.com' }
    );
    expect(valueOf(out, 'CENTRAL_ADMIN_URL')).toEqual(['https://admin.ald1n.com']);
    expect(out).toContain('OWNER=1');
  });

  it('an empty CENTRAL_ADMIN_URL= counts as absent', () => {
    for (const blank of ['CENTRAL_ADMIN_URL=', "CENTRAL_ADMIN_URL=''", 'CENTRAL_ADMIN_URL=   ']) {
      const out = mergeEnv(
        `${blank}\nOWNER=1\n`,
        { CENTRAL_ADMIN_URL: 'https://baked.ald1n.com' },
        paths
      );
      expect(valueOf(out, 'CENTRAL_ADMIN_URL')).toEqual(['https://baked.ald1n.com']);
    }
  });
});

describe('check-central-admin-url (the line gateway.iss reads)', () => {
  const production = JSON.stringify({ BUILD_ENV: 'production' });
  const staging = JSON.stringify({ BUILD_ENV: 'staging' });

  it('says ok with the normalized address and whether the host is foreign', () => {
    expect(checkLine(production, 'https://Admin.ald1n.com./')).toBe(
      'ok\thttps://admin.ald1n.com\t0'
    );
    expect(checkLine(production, 'https://admin.example.rs')).toBe(
      'ok\thttps://admin.example.rs\t1'
    );
    expect(checkLine(staging, 'http://192.168.1.199:3100')).toBe(
      'ok\thttp://192.168.1.199:3100\t0'
    );
  });

  it('says error with a Serbian reason for a refused address, an empty one and a broken file', () => {
    expect(checkLine(production, 'http://admin.ald1n.com')).toMatch(/^error\tAdresa .*https/);
    expect(checkLine(production, '  ')).toMatch(/^error\t/);
    expect(checkLine('', 'https://admin.ald1n.com')).toMatch(/^error\t.*BUILD_ENV|^error\t.*JSON/);
    expect(checkLine('{}', 'https://admin.ald1n.com')).toMatch(/^error\t.*BUILD_ENV/);
  });
});

describe('the release build runs on Node 20', () => {
  // Node 20 cannot load a .ts file, so nothing build.mjs imports (directly or through its
  // relative imports) may be one. Static `import ... from` and `export ... from` are followed.
  const importGraph = (entry) => {
    const seen = new Set();
    const specifiers = [];
    const visit = (file) => {
      if (seen.has(file)) return;
      seen.add(file);
      const source = fs.readFileSync(file, 'utf8');
      for (const m of source.matchAll(
        /^\s*(?:import|export)\b[^'"`;]*?\bfrom\s*['"]([^'"]+)['"]/gm
      )) {
        specifiers.push([file, m[1]]);
        if (m[1].startsWith('.')) visit(path.resolve(path.dirname(file), m[1]));
      }
      for (const m of source.matchAll(/^\s*import\s*['"]([^'"]+)['"]/gm))
        specifiers.push([file, m[1]]);
    };
    visit(entry);
    return { files: [...seen], specifiers };
  };

  it('build.mjs has no .ts anywhere in its import chain, and every relative import exists', () => {
    const { files, specifiers } = importGraph(
      fileURLToPath(new URL('./build.mjs', import.meta.url))
    );
    expect(files.some((f) => f.endsWith('central-admin-url.js'))).toBe(true);
    expect(specifiers.filter(([, s]) => /\.[cm]?tsx?$/.test(s))).toEqual([]);
    expect(files.filter((f) => /\.[cm]?tsx?$/.test(f) || !fs.existsSync(f))).toEqual([]);
  });

  it('the shared rules are plain JavaScript, and the staged check is the compiled .js of that source', () => {
    expect(fs.existsSync(new URL('../src/installer/central-admin-url.js', import.meta.url))).toBe(
      true
    );
    expect(fs.existsSync(new URL('../src/installer/central-admin-url.ts', import.meta.url))).toBe(
      false
    );
    expect(PREFLIGHT_DIST_FILES).toEqual(
      expect.arrayContaining([
        'installer/central-admin-url.js',
        'installer/check-central-admin-url.js',
      ])
    );
    expect(PREFLIGHT_DIST_FILES.filter((f) => !f.endsWith('.js'))).toEqual([]);
    const iss = fs.readFileSync(new URL('./gateway.iss', import.meta.url), 'utf8');
    expect(iss).toContain('check-central-admin-url.js');
    expect(iss).not.toMatch(/central-admin-url\.ts/);
  });
});

describe('gateway.iss', () => {
  const bytes = fs.readFileSync(new URL('./gateway.iss', import.meta.url));

  // Without a BOM Inno Setup reads the script as ANSI and the Serbian letters break.
  it('starts with a UTF-8 BOM (EF BB BF)', () => {
    expect([...bytes.subarray(0, 3)]).toEqual([0xef, 0xbb, 0xbf]);
  });

  it('keeps no address rules of its own and passes no production flag', () => {
    const text = bytes.toString('utf8');
    expect(text).not.toMatch(/ProductionBuild|IsProductionBuild|--production/);
    expect(text).not.toMatch(/ald1n\.com'\)|EndsWithText/);
    expect(text).toMatch(/check-central-admin-url/);
    expect(text).toMatch(/AllowOtherCentralAdmin/);
    expect(text).toContain('Adresa nije admin.ald1n.com. Nastavi samo ako je to namerno.');
  });

  it('reads a BOM and a quoted .env value in one way', () => {
    const text = bytes.toString('utf8');
    expect(text).toMatch(/function StripBom/);
    expect(text).not.toMatch(/#\$EF#\$BB#\$BF\) then\s+Line := Copy/);
  });
});
