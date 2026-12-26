// The Centralni Admin address rules exist ONCE (src/installer/central-admin-url.js). build.mjs,
// configure.js and Setup's check (check-central-admin-url.js) all call it; gateway.iss has no rules
// of its own. Everything here is pure and runs on every OS, so the Ubuntu CI covers it. The CLI
// tests of configure.js (configure.test.ts) are Windows-only; see "Manual check of the wizard"
// in the gateway README for what a Windows run adds.
import { generateKeyPairSync } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseEnv } from 'node:util';
import { afterAll, describe, expect, it } from 'vitest';
import { checkLine, run } from '../src/installer/check-central-admin-url.ts';
import {
  checkCentralAdminUrl,
  existingCentralAdminUrl,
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
  // A non-default port is not the production Centralni Admin: it needs the same opt-in as a foreign host.
  [
    'https://admin.ald1n.com:8443',
    'https://admin.ald1n.com:8443',
    'https://admin.ald1n.com:8443',
    true,
  ],
  ['https://admin.ald1n.com:0', 'https://admin.ald1n.com:0', 'https://admin.ald1n.com:0', true],
  // Test-environment names are refused in production, also as part of a label (the registered
  // domain itself may contain them).
  ['https://admin-stg.ald1n.com', null, 'https://admin-stg.ald1n.com', false],
  ['https://stg-admin.ald1n.com', null, 'https://stg-admin.ald1n.com', false],
  ['https://admin-dev.ald1n.com', null, 'https://admin-dev.ald1n.com', false],
  ['https://test.ald1n.com', null, 'https://test.ald1n.com', false],
  ['https://admin-qa.ald1n.com', null, 'https://admin-qa.ald1n.com', false],
  ['https://uat-admin.ald1n.com', null, 'https://uat-admin.ald1n.com', false],
  ['https://stage.ald1n.com', null, 'https://stage.ald1n.com', false],
  ['https://admin-stage.ald1n.com', null, 'https://admin-stage.ald1n.com', false],
  ['https://sandbox.ald1n.com', null, 'https://sandbox.ald1n.com', false],
  ['https://admin-demo.ald1n.com', null, 'https://admin-demo.ald1n.com', false],
  ['https://preprod.ald1n.com', null, 'https://preprod.ald1n.com', false],
  ['https://x.test-kafe.rs', 'https://x.test-kafe.rs', 'https://x.test-kafe.rs', true],
  ['https://test-kafe.rs', 'https://test-kafe.rs', 'https://test-kafe.rs', true],
  // The new words are matched as whole parts, and the registered domain keeps its name.
  ['https://demo-kafe.rs', 'https://demo-kafe.rs', 'https://demo-kafe.rs', true],
  ['https://x.qa-kafe.rs', 'https://x.qa-kafe.rs', 'https://x.qa-kafe.rs', true],
  [
    'https://backstage.ald1n.com',
    'https://backstage.ald1n.com',
    'https://backstage.ald1n.com',
    true,
  ],
  // A test word inside a longer word is no test environment (an unanchored regex would refuse these).
  ...['qatar', 'squat', 'demonstrator', 'devon', 'attestation', 'preproduction', 'sandboxes'].map(
    (word) => [
      `https://${word}.ald1n.com`,
      `https://${word}.ald1n.com`,
      `https://${word}.ald1n.com`,
      true,
    ]
  ),
  // Under co.rs, org.rs and the other Serbian second-level suffixes the registered domain has three
  // labels: demo.co.rs is a name somebody registered, not a test environment of co.rs.
  ['https://admin.demo.co.rs', 'https://admin.demo.co.rs', 'https://admin.demo.co.rs', true],
  ['https://demo.co.rs', 'https://demo.co.rs', 'https://demo.co.rs', true],
  ['https://admin.test.org.rs', 'https://admin.test.org.rs', 'https://admin.test.org.rs', true],
  ['https://admin.qa.gov.rs', 'https://admin.qa.gov.rs', 'https://admin.qa.gov.rs', true],
  // The same holds under the common second-level suffixes of other country codes.
  ['https://admin.demo.co.uk', 'https://admin.demo.co.uk', 'https://admin.demo.co.uk', true],
  ['https://demo.com.au', 'https://demo.com.au', 'https://demo.com.au', true],
  ['https://admin.test.co.jp', 'https://admin.test.co.jp', 'https://admin.test.co.jp', true],
  ['https://test.org.uk', 'https://test.org.uk', 'https://test.org.uk', true],
  ['https://admin-qa.demo.com.br', null, 'https://admin-qa.demo.com.br', false],
  ['https://demo.cafe.co.uk', null, 'https://demo.cafe.co.uk', false],
  // A test word below the registered domain is still refused, with or without the second level.
  ['https://demo.cafe.co.rs', null, 'https://demo.cafe.co.rs', false],
  ['https://admin-qa.cafe.org.rs', null, 'https://admin-qa.cafe.org.rs', false],
  ['https://uat.kafe.ac.rs', null, 'https://uat.kafe.ac.rs', false],
  ['https://demo.cafe.rs', null, 'https://demo.cafe.rs', false],
  ['https://admin.demo.rs', 'https://admin.demo.rs', 'https://admin.demo.rs', true],
  // Only admin.ald1n.com is free of the warning: every other host, ald1n.com subdomains
  // included (pos.ald1n.com is the restaurants' admin-web), needs the confirmation.
  ['https://pos.ald1n.com', 'https://pos.ald1n.com', 'https://pos.ald1n.com', true],
  ['https://meni.ald1n.com', 'https://meni.ald1n.com', 'https://meni.ald1n.com', true],
  ['https://www.ald1n.com', 'https://www.ald1n.com', 'https://www.ald1n.com', true],
  ['https://x.admin.ald1n.com', 'https://x.admin.ald1n.com', 'https://x.admin.ald1n.com', true],
  [
    'https://developer.ald1n.com',
    'https://developer.ald1n.com',
    'https://developer.ald1n.com',
    true,
  ],
  ['  https://admin.ald1n.com  ', 'https://admin.ald1n.com', 'https://admin.ald1n.com', false],
  ['https://ald1n.com', 'https://ald1n.com', 'https://ald1n.com', true],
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
  // WHATWG would let these through as host characters; one would end up in .env and in argv.
  ['https://a%22b.ald1n.com', null, null, false],
  ['https://a%27b.ald1n.com', null, null, false],
  ['https://a%24b.ald1n.com', null, null, false],
  ['https://a%22b.example.rs', null, null, false],
  ['https://a%60b.ald1n.com', null, null, false],
  ['https://a%5Cb.ald1n.com', null, null, false],
  ['https://a%00b.ald1n.com', null, null, false],
  ['https://a$b.ald1n.com', null, null, false],
  ["https://a'b.ald1n.com", null, null, false],
  ['https://a_b.ald1n.com', null, null, false],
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
      UGPOS_UPDATE_TRUSTED_PUBLIC_KEY: generateKeyPairSync('ed25519')
        .publicKey.export({ format: 'der', type: 'spki' })
        .toString('base64'),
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

describe('host characters and homographs', () => {
  // U+0430 CYRILLIC SMALL LETTER A looks like the Latin "a".
  const HOMOGRAPH = 'https://\u0430ld1n.com';

  it('a Cyrillic look-alike of ald1n.com is foreign, and is stored (and shown) as punycode', () => {
    for (const env of ['production', 'staging']) {
      const checked = checkCentralAdminUrl(HOMOGRAPH, env);
      expect(checked.ok).toBe(true);
      expect(checked.url).toMatch(/^https:\/\/xn--[a-z0-9-]+\.com$/);
      expect(checked.url).not.toContain('ald1n');
    }
    expect(checkCentralAdminUrl(HOMOGRAPH, 'production').foreign).toBe(true);
    // What the wizard warns about is the normalized (punycode) address.
    expect(checkLine(JSON.stringify({ BUILD_ENV: 'production' }), HOMOGRAPH)).toMatch(
      /^ok\thttps:\/\/xn--[a-z0-9-]+\.com\t1$/
    );
    // A look-alike label in FRONT of the real domain is the owner's domain, but not admin.ald1n.com.
    expect(checkCentralAdminUrl('https://\u0430dmin.ald1n.com', 'production')).toMatchObject({
      ok: true,
      foreign: true,
    });
  });

  it('refuses a host with a quote, backtick, backslash, NUL, $ or % in any form', () => {
    for (const host of [
      'a%22b',
      'a%27b',
      'a%24b',
      'a%25b',
      'a%60b',
      'a%5Cb',
      'a%00b',
      "a'b",
      'a$b',
    ]) {
      for (const env of ['production', 'staging']) {
        expect(checkCentralAdminUrl(`https://${host}.ald1n.com`, env).ok).toBe(false);
      }
    }
  });
});

describe('the address already in .env', () => {
  const paths = { root: 'C:\\Gateway', version: '1.4.0' };

  it.each([
    ['CENTRAL_ADMIN_URL=https://x.example.rs', 'https://x.example.rs'],
    ['CENTRAL_ADMIN_URL = https://x.example.rs', 'https://x.example.rs'],
    ['  CENTRAL_ADMIN_URL\t=\thttps://x.example.rs  ', 'https://x.example.rs'],
    ['export CENTRAL_ADMIN_URL=https://x.example.rs', 'https://x.example.rs'],
    ['export   CENTRAL_ADMIN_URL = "https://x.example.rs"', 'https://x.example.rs'],
    ["CENTRAL_ADMIN_URL='https://x.example.rs'", 'https://x.example.rs'],
    ['CENTRAL_ADMIN_URL="https://x.example.rs" # note', 'https://x.example.rs'],
    ['CENTRAL_ADMIN_URL=https://x.example.rs # note', 'https://x.example.rs'],
    ['\uFEFFCENTRAL_ADMIN_URL=https://x.example.rs', 'https://x.example.rs'],
    ['OTHER=1\r\nCENTRAL_ADMIN_URL=https://x.example.rs\r\n', 'https://x.example.rs'],
    ['CENTRAL_ADMIN_URL=', ''],
    ["CENTRAL_ADMIN_URL=''", ''],
    ['# CENTRAL_ADMIN_URL=https://commented.example.rs', ''],
    ['XCENTRAL_ADMIN_URL=https://other.example.rs', ''],
    ['', ''],
  ])('reads %j as %j', (text, expected) => {
    expect(existingCentralAdminUrl(text)).toBe(expected);
  });

  it('the last non-empty occurrence counts, as util.parseEnv (the gateway loader) and mergeEnv leave it', () => {
    const text =
      'CENTRAL_ADMIN_URL=https://a.example.rs\nCENTRAL_ADMIN_URL=https://b.example.rs\nCENTRAL_ADMIN_URL=\n';
    expect(existingCentralAdminUrl(text)).toBe('https://b.example.rs');
    // The same file after mergeEnv, read by the real loader: the same address.
    const merged = mergeEnv(text, { CENTRAL_ADMIN_URL: 'https://baked.ald1n.com' }, paths);
    expect(parseEnv(merged).CENTRAL_ADMIN_URL).toBe('https://b.example.rs');
  });

  it('mergeEnv keeps "CENTRAL_ADMIN_URL = https://x" when the wizard passes nothing', () => {
    const existing = 'CENTRAL_ADMIN_URL = https://x.example.rs\nOWNER=1\n';
    const out = mergeEnv(existing, { CENTRAL_ADMIN_URL: 'https://baked.ald1n.com' }, paths);
    expect(out).toContain('CENTRAL_ADMIN_URL = https://x.example.rs');
    expect(out).not.toContain('baked.ald1n.com');
    // The address Setup proposes is the one mergeEnv keeps.
    expect(existingCentralAdminUrl(existing)).toBe('https://x.example.rs');
  });

  it('an empty value counts as absent for every installer-defaulted key, and only those', () => {
    const out = mergeEnv(
      'LOG_LEVEL=\nCLOUD_API_URL=\nOWNER_NOTE=\n',
      { CLOUD_API_URL: 'https://api.example.rs' },
      paths
    );
    expect(out).toContain('LOG_LEVEL=info');
    expect(out).toContain('CLOUD_API_URL=https://api.example.rs');
    expect(out).toContain('OWNER_NOTE=\n');
  });
});

describe('check-central-admin-url run()', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gw-check-'));
  afterAll(() => fs.rmSync(dir, { recursive: true, force: true }));
  const defaults = path.join(dir, 'installer-defaults.json');
  fs.writeFileSync(defaults, JSON.stringify({ BUILD_ENV: 'production' }));

  it('writes the result line behind a UTF-8 BOM (Inno Setup reads the Serbian letters from it)', () => {
    const out = path.join(dir, 'a.txt');
    expect(run(['--defaults', defaults, '--url', 'https://admin.example.rs', '--out', out])).toBe(
      0
    );
    const text = fs.readFileSync(out, 'utf8');
    expect(text.charCodeAt(0)).toBe(0xfeff);
    expect(text.slice(1)).toBe('ok\thttps://admin.example.rs\t1\n');
    expect([...fs.readFileSync(out).subarray(0, 3)]).toEqual([0xef, 0xbb, 0xbf]);

    const bad = path.join(dir, 'b.txt');
    run(['--defaults', defaults, '--url', 'http://admin.ald1n.com', '--out', bad]);
    expect(fs.readFileSync(bad, 'utf8')).toMatch(
      /^\uFEFFerror\tAdresa Centralnog Admina mora počinjati sa https/
    );
  });

  it('a missing or unreadable defaults file is an error line, not a crash', () => {
    const out = path.join(dir, 'c.txt');
    expect(
      run(['--defaults', path.join(dir, 'nope.json'), '--url', 'https://a.ald1n.com', '--out', out])
    ).toBe(0);
    expect(fs.readFileSync(out, 'utf8')).toMatch(/^\uFEFFerror\t/);
  });

  it('reads the existing address from a .env with the shared parser', () => {
    const env = path.join(dir, '.env');
    fs.writeFileSync(env, 'CENTRAL_ADMIN_URL = "https://x.example.rs"\n');
    const out = path.join(dir, 'd.txt');
    expect(run(['--existing-env', env, '--out', out])).toBe(0);
    expect(fs.readFileSync(out, 'utf8')).toBe('\uFEFFexisting\thttps://x.example.rs\n');
    // No .env at all: an empty address.
    run(['--existing-env', path.join(dir, 'none.env'), '--out', out]);
    expect(fs.readFileSync(out, 'utf8')).toBe('\uFEFFexisting\t\n');
  });

  it('refuses missing arguments (exit 2) and unknown options (parseArgs is strict)', () => {
    expect(run(['--defaults', defaults, '--url', 'https://a.ald1n.com'])).toBe(2);
    expect(run(['--out', path.join(dir, 'e.txt')])).toBe(2);
    expect(() => run(['--out', path.join(dir, 'e.txt'), '--bogus'])).toThrow();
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
