// CA go-live item 9: what a PRODUCTION gateway build points at.
//   1. the build bakes in the production Centralni Admin URL and the pinned root key set,
//   2. the gateway walks the key chain through GET /v1/keys?since=,
//   3. a staging parent cannot be reached from a production install.
// The parent is ParentDouble: key sets are signed with the real SDK, so a chain that is walked here
// was verified with real Ed25519 signatures. Key material is generated at run time, never written
// into this file.
import { generateKeyPairSync } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { runMigrations } from '../src/database/migrate.ts';
import { assertInsecureParentAllowed } from '../src/config/index.ts';
import { mergeEnv } from '../src/installer/configure.ts';
import { LicenceClient } from '../src/licensing/licence-client.ts';
import { LicenceManager, parseRootKeySet } from '../src/licensing/licence-manager.ts';
import { LicenceStore } from '../src/licensing/licence-store.ts';
import { ParentDouble } from '../src/test-support/parent-double.ts';
import { decodePin, holdsPublicTestKey } from '../src/installer/test-trust-root.js';
import { installerDefaultsJson, isccArgs, readInputs } from './build.mjs';

// docs/deploy/produkcija-ald1n.md: Centralni Admin is admin.<domain>; staging is *.stg.<domain>
// or the NAS on the LAN (plain http, only with the staging-only insecure flag).
const PROD_URL = 'https://admin.ald1n.com';
const STAGING_HTTPS_URL = 'https://admin.stg.ald1n.com';
const STAGING_LAN_URL = 'http://192.168.1.199:3100';
const HOUR = 60 * 60 * 1000;
const logger = { info() {}, warn() {}, error() {}, debug() {} };

// UGPOS_ADMIN_WEB_URL is admin-web (Upravljanje lokalom), a different product from Centralni Admin;
// it lives on pos.ald1n.com next to cloud-api.
// A production build also needs the update public key (A1); generated here, never written to disk.
const UPDATE_KEY = generateKeyPairSync('ed25519')
  .publicKey.export({ format: 'der', type: 'spki' })
  .toString('base64');
const base = {
  UGPOS_CLOUD_API_URL: 'https://pos.ald1n.com',
  UGPOS_ADMIN_WEB_URL: 'https://pos.ald1n.com',
  UGPOS_BUILD_ENV: 'production',
  UGPOS_UPDATE_TRUSTED_PUBLIC_KEY: UPDATE_KEY,
};

let nowMs;
const now = () => new Date(nowMs);
let double;
let dataDir;
let db;

beforeEach(() => {
  nowMs = Date.parse('2026-12-20T10:00:00.000Z');
  double = new ParentDouble(now());
  double.now = now;
  dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gw-prod-urls-'));
  db = new Database(path.join(dataDir, 'site-gateway.db'));
  runMigrations(db);
});
afterEach(() => {
  db.close();
  fs.rmSync(dataDir, { recursive: true, force: true });
});

/** The .env lines the installed service reads, as a map (quotes stripped). */
function parseEnv(text) {
  const out = {};
  for (const line of text.split(/\r?\n/)) {
    const m = /^([\w.-]+)=(.*)$/.exec(line);
    if (m) out[m[1]] = m[2].replace(/^'(.*)'$/, '$1');
  }
  return out;
}

/** A production build's inputs, rendered into the .env the installer writes on the till. */
function productionEnvFile(url = PROD_URL) {
  const inputs = readInputs({
    ...base,
    UGPOS_CENTRAL_ADMIN_URL: url,
    UGPOS_CENTRAL_ADMIN_ROOT_KEYSET: JSON.stringify(double.rootKeySetEnvelope()),
  });
  const text = mergeEnv('', inputs.defaults, {
    root: 'C:\\ProgramData\\UgostiteljskiPOS\\Gateway',
    version: '1.4.0',
  });
  return { inputs, text, env: parseEnv(text) };
}

describe('a production build points at production Centralni Admin', () => {
  it('writes the production URL and the pinned root key set into the service .env', () => {
    const { inputs, env } = productionEnvFile();

    expect(inputs.defaults.CENTRAL_ADMIN_URL).toBe(PROD_URL);
    expect(env.CENTRAL_ADMIN_URL).toBe(PROD_URL);
    expect(env.NODE_ENV).toBe('production');
    expect(env.CENTRAL_ADMIN_ALLOW_INSECURE).toBeUndefined();

    // The pin round-trips into the key set the gateway trusts: exactly the production root.
    expect(parseRootKeySet(env.CENTRAL_ADMIN_ROOT_KEYSET, now())).toEqual(double.rootKeySet());
    const staging = new ParentDouble(now());
    expect(parseRootKeySet(env.CENTRAL_ADMIN_ROOT_KEYSET, now())).not.toEqual(staging.rootKeySet());
  });
});

describe('the gateway walks the key chain through GET /v1/keys?since=', () => {
  it('asks since the issued_at it already trusts, one accepted set at a time', async () => {
    const queries = [];
    const recording = async (input, init) => {
      const url = new URL(String(input));
      if (url.pathname === '/v1/keys') queries.push(url.search);
      return double.fetch(input, init);
    };
    const store = new LicenceStore(db, dataDir);
    const licence = new LicenceManager({
      store,
      client: new LicenceClient({ baseUrl: double.baseUrl, fetchImpl: recording, now }),
      rootKeySet: double.rootKeySet(),
      logger,
      version: '1.4.0',
      now,
    });
    expect(await licence.activate(double.issueActivationCode())).toMatchObject({ ok: true });
    queries.length = 0; // activation itself may have synced keys; only the sync below counts

    const rootIssuedAt = double.rootKeySet().issued_at;
    nowMs += HOUR;
    double.rotateKey();
    nowMs += HOUR;
    double.rotateKey();
    const latest = double.latestKeySetEnvelope();
    await licence.syncKeys();

    // First page from the pinned root, second from the newest accepted set (which returns nothing).
    expect(queries).toEqual([
      `?since=${encodeURIComponent(rootIssuedAt)}`,
      `?since=${encodeURIComponent(latest.payload.issued_at)}`,
    ]);
    // The walk really chained: both rotations were accepted and stored.
    expect(store.getKeySet()).toEqual({
      issued_at: latest.payload.issued_at,
      keys: latest.payload.keys,
    });
    expect(store.getKeyChain()).toHaveLength(2);
  });
});

describe('a staging parent cannot be reached from a production install', () => {
  it('refuses a plain-http LAN parent without the insecure flag, before any request', () => {
    let fetched = 0;
    const spy = async () => {
      fetched++;
      return new Response('{}');
    };
    expect(
      () => new LicenceClient({ baseUrl: STAGING_LAN_URL, fetchImpl: spy, allowInsecure: false })
    ).toThrow(/https/);
    expect(fetched).toBe(0);
  });

  it('refuses to start when the insecure flag is added to the production .env', () => {
    const { env } = productionEnvFile();
    const tampered = { ...env, CENTRAL_ADMIN_ALLOW_INSECURE: '1' };
    expect(() => assertInsecureParentAllowed(tampered)).toThrow(/staging only/);
    // Control: the same env without the flag starts.
    expect(() => assertInsecureParentAllowed(env)).not.toThrow();
  });

  it('never lets the insecure flag into a shipped installer', () => {
    const inputs = readInputs({
      ...base,
      UGPOS_CENTRAL_ADMIN_URL: PROD_URL,
      CENTRAL_ADMIN_ALLOW_INSECURE: '1',
      UGPOS_CENTRAL_ADMIN_ALLOW_INSECURE: '1',
    });
    expect(inputs.defaults.CENTRAL_ADMIN_ALLOW_INSECURE).toBeUndefined();
    expect(() =>
      mergeEnv(
        '',
        { ...inputs.defaults, CENTRAL_ADMIN_ALLOW_INSECURE: '1' },
        { root: 'C:\\x', version: '1.4.0' }
      )
    ).toThrow(/staging-only/);
  });

  // build.mjs knows a production build (UGPOS_BUILD_ENV=production): there the Centralni Admin
  // address must be a public https host, never a staging or LAN one. The rules themselves are
  // tested in central-admin-url.test.mjs; here only that the build applies them.
  it('a production build refuses the staging https host', () => {
    expect(() => readInputs({ ...base, UGPOS_CENTRAL_ADMIN_URL: STAGING_HTTPS_URL })).toThrow(
      /UGPOS_CENTRAL_ADMIN_URL je adresa probnog \(staging\)/
    );
  });

  it.each(['https://nas.local.', 'https://localhost.', 'https://192.168.1.199'])(
    'a production build refuses %s (not a public host)',
    (url) => {
      expect(() => readInputs({ ...base, UGPOS_CENTRAL_ADMIN_URL: url })).toThrow(
        /UGPOS_CENTRAL_ADMIN_URL/
      );
    }
  );

  it('a production build refuses a plain-http LAN parent', () => {
    expect(() => readInputs({ ...base, UGPOS_CENTRAL_ADMIN_URL: STAGING_LAN_URL })).toThrow(
      /UGPOS_CENTRAL_ADMIN_URL mora počinjati sa https/
    );
  });

  it('a production build accepts only https', () => {
    expect(() =>
      readInputs({ ...base, UGPOS_CENTRAL_ADMIN_URL: 'http://admin.ald1n.com' })
    ).toThrow(/https/);
    expect(
      readInputs({ ...base, UGPOS_CENTRAL_ADMIN_URL: 'https://admin.ald1n.com/' }).defaults
        .CENTRAL_ADMIN_URL
    ).toBe(PROD_URL);
  });

  it('UGPOS_BUILD_ENV is required: unset or mistyped fails the build, it never means staging', () => {
    const { UGPOS_BUILD_ENV: _drop, ...unset } = base;
    expect(() => readInputs({ ...unset, UGPOS_CENTRAL_ADMIN_URL: PROD_URL })).toThrow(
      /UGPOS_BUILD_ENV is required/
    );
    expect(() =>
      readInputs({ ...base, UGPOS_BUILD_ENV: 'prod', UGPOS_CENTRAL_ADMIN_URL: PROD_URL })
    ).toThrow(/UGPOS_BUILD_ENV must be/);
    expect(() => readInputs({ ...base, UGPOS_BUILD_ENV: '  ' })).toThrow(/UGPOS_BUILD_ENV/);
  });

  it('a production build needs an address', () => {
    expect(() => readInputs(base)).toThrow(/UGPOS_CENTRAL_ADMIN_URL is required/);
  });

  it('a staging build without an address never gets a production one from the installer', () => {
    const inputs = readInputs({ ...base, UGPOS_BUILD_ENV: 'staging' });
    expect(inputs.missing.join('\n')).toMatch(/UGPOS_CENTRAL_ADMIN_URL/);
    const args = isccArgs({ ...inputs, version: '1.4.0', stageDir: 'C:\\o\\stage' });
    expect(args.join(' ')).not.toMatch(/CentralAdminUrl|ProductionBuild/);
    // gateway.iss must not carry its own production fallback either.
    const iss = fs.readFileSync(new URL('./gateway.iss', import.meta.url), 'utf8');
    expect(iss).toMatch(/#define CentralAdminUrl ""/);
    expect(iss).not.toMatch(/#define CentralAdminUrl "[^"]/);
  });

  it('a production build tells the installer its address; the environment travels in the defaults file', () => {
    const inputs = readInputs({ ...base, UGPOS_CENTRAL_ADMIN_URL: PROD_URL });
    const args = isccArgs({ ...inputs, version: '1.4.0', stageDir: 'C:\\o\\stage' });
    expect(args).toContain(`/DCentralAdminUrl=${PROD_URL}`);
    expect(args.join(' ')).not.toMatch(/ProductionBuild/);
    expect(JSON.parse(installerDefaultsJson(inputs)).BUILD_ENV).toBe('production');
  });

  // Go-live step 10: the first production root is pinned into a production build for admin.ald1n.com
  // without anyone passing it. The expected key is written out here (the value of GET
  // https://admin.ald1n.com/v1/keys), not read back from build.mjs, so a wrong pin cannot pass.
  const PRODUCTION_KEY_ID = 'sig-20261224004300-Q23U3T';
  const PRODUCTION_PUBLIC_KEY = '8D0eh8rRV0-wwaN8XLq2FsWEIOURfFikFKn7Dh7w4CA';
  // The set was issued 2026-12-24; the suite's clock sits earlier and parseRootKeySet refuses a future set.
  const AFTER_ISSUE = new Date('2026-12-25T00:00:00.000Z');

  it('a production build for admin.ald1n.com pins the production root by itself', () => {
    const inputs = readInputs({ ...base, UGPOS_CENTRAL_ADMIN_URL: PROD_URL });
    const pinned = parseRootKeySet(inputs.defaults.CENTRAL_ADMIN_ROOT_KEYSET, AFTER_ISSUE);
    expect(pinned.keys).toHaveLength(1);
    expect(pinned.keys[0]).toMatchObject({
      key_id: PRODUCTION_KEY_ID,
      public_key: PRODUCTION_PUBLIC_KEY,
      active_until: null,
    });
    expect(inputs.missing.join('\n')).not.toMatch(/ROOT_KEYSET/);
    // Exact dates, written out: a pin issued or active at another time is another set.
    const raw = JSON.parse(
      Buffer.from(inputs.defaults.CENTRAL_ADMIN_ROOT_KEYSET, 'base64').toString('utf8')
    );
    expect(raw.issued_at).toBe('2026-12-24T00:43:00.403Z');
    expect(raw.keys[0].active_from).toBe('2026-12-24T00:43:00.403Z');
    // The wizard's .env gets exactly that pin.
    const env = parseEnv(
      mergeEnv('', inputs.defaults, {
        root: 'C:\\ProgramData\\UgostiteljskiPOS\\Gateway',
        version: '1.4.0',
      })
    );
    expect(parseRootKeySet(env.CENTRAL_ADMIN_ROOT_KEYSET, AFTER_ISSUE).keys[0].public_key).toBe(
      PRODUCTION_PUBLIC_KEY
    );
  });

  it('the default production pin is not a published test key', () => {
    const { defaults } = readInputs({ ...base, UGPOS_CENTRAL_ADMIN_URL: PROD_URL });
    // Defined first: holdsPublicTestKey(undefined) is false too, so without this a deleted default
    // branch would leave this test green.
    expect(typeof defaults.CENTRAL_ADMIN_ROOT_KEYSET).toBe('string');
    expect(holdsPublicTestKey(defaults.CENTRAL_ADMIN_ROOT_KEYSET)).toBe(false);
    // 32 bytes of Ed25519 key, base64url.
    expect(Buffer.from(PRODUCTION_PUBLIC_KEY, 'base64url')).toHaveLength(32);
  });

  it('a pin given explicitly is used as given, not replaced by the default', () => {
    const pin = JSON.stringify(double.rootKeySetEnvelope());
    const inputs = readInputs({
      ...base,
      UGPOS_CENTRAL_ADMIN_URL: PROD_URL,
      UGPOS_CENTRAL_ADMIN_ROOT_KEYSET: pin,
    });
    expect(parseRootKeySet(inputs.defaults.CENTRAL_ADMIN_ROOT_KEYSET, now())).toEqual(
      double.rootKeySet()
    );
  });

  it('a production build for another parent must bring its own pin, it does not just warn', () => {
    const other = { ...base, UGPOS_CENTRAL_ADMIN_URL: 'https://admin.customer-parent.com' };
    expect(() => readInputs(other)).toThrow(/UGPOS_CENTRAL_ADMIN_ROOT_KEYSET is required/);
    const pin = JSON.stringify(double.rootKeySetEnvelope());
    const inputs = readInputs({ ...other, UGPOS_CENTRAL_ADMIN_ROOT_KEYSET: pin });
    expect(parseRootKeySet(inputs.defaults.CENTRAL_ADMIN_ROOT_KEYSET, now())).toEqual(
      double.rootKeySet()
    );
  });

  it('a staging build without a pin still builds and only warns', () => {
    const inputs = readInputs({
      ...base,
      UGPOS_BUILD_ENV: 'staging',
      UGPOS_CENTRAL_ADMIN_URL: 'https://admin.customer-parent.com',
    });
    expect(inputs.defaults.CENTRAL_ADMIN_ROOT_KEYSET).toBeUndefined();
    expect(inputs.missing.join('\n')).toMatch(/UGPOS_CENTRAL_ADMIN_ROOT_KEYSET/);
  });

  // JSON that is not a key set parses, so it used to be accepted and shipped a gateway that locks itself.
  it.each([
    ['an empty object', '{}'],
    ['null', 'null'],
    ['an array', '[]'],
    ['a number', '5'],
    ['a set with no keys', '{"issued_at":"2026-12-24T00:00:00Z","keys":[]}'],
    ['a signed set with no keys', '{"payload":{"keys":[]}}'],
    ['base64 of an empty object', Buffer.from('{}').toString('base64')],
    ['base64 of null', Buffer.from('null').toString('base64')],
  ])('a pin that is %s fails the build, production and staging alike', (_name, pin) => {
    for (const buildEnv of ['production', 'staging']) {
      expect(() =>
        readInputs({
          ...base,
          UGPOS_BUILD_ENV: buildEnv,
          UGPOS_CENTRAL_ADMIN_URL: PROD_URL,
          UGPOS_CENTRAL_ADMIN_ROOT_KEYSET: pin,
        })
      ).toThrow(/UGPOS_CENTRAL_ADMIN_ROOT_KEYSET/);
    }
  });
  // The structural rules of parseRootKeySet: a pin the gateway refuses must stop the build, not the till.
  describe('a pin the gateway would refuse', () => {
    const okKey = (over = {}) => ({
      key_id: 'root-1',
      public_key: Buffer.alloc(32, 7).toString('base64url'),
      active_from: '2026-12-01T00:00:00Z',
      active_until: null,
      ...over,
    });
    const set = (keys, issued_at = '2026-12-01T00:00:00Z') => ({ issued_at, keys });
    // The key under test beside an open one, so the 'no key is open' rule cannot be what refuses the set.
    const withOpenKey = (over) => set([okKey(), okKey({ key_id: 'root-2', ...over })]);
    // The last of the 43 characters of a 32-byte key carries two spare bits that must be zero. Setting
    // one reads as the same 32 bytes in Buffer, but the SDK's fromBase64Url (0.9.2) refuses text that
    // does not re-encode to itself, so the till would stay locked.
    const ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';
    const CANONICAL = Buffer.alloc(32, 7).toString('base64url');
    const NON_CANONICAL = CANONICAL.slice(0, -1) + ALPHABET[ALPHABET.indexOf(CANONICAL.at(-1)) + 1];
    const buildWith = (pin, buildEnv = 'production') =>
      readInputs({
        ...base,
        UGPOS_BUILD_ENV: buildEnv,
        UGPOS_CENTRAL_ADMIN_URL: PROD_URL,
        UGPOS_CENTRAL_ADMIN_ROOT_KEYSET: typeof pin === 'string' ? pin : JSON.stringify(pin),
      });

    it('control: a well-formed set builds, in both shapes', () => {
      expect(() => buildWith(set([okKey()]))).not.toThrow();
      expect(() => buildWith({ payload: { type: 'keyset', ...set([okKey()]) } })).not.toThrow();
    });

    it.each([
      [
        'a 31-byte public_key',
        set([okKey({ public_key: Buffer.alloc(31, 7).toString('base64url') })]),
      ],
      [
        'a 33-byte public_key',
        set([okKey({ public_key: Buffer.alloc(33, 7).toString('base64url') })]),
      ],
      [
        'a public_key with characters outside base64url',
        set([okKey({ public_key: '+'.repeat(43) })]),
      ],
      ['a short placeholder public_key', set([okKey({ public_key: 'b' })])],
      ['no key_id', set([okKey({ key_id: undefined })])],
      ['no public_key', set([okKey({ public_key: undefined })])],
      ['no issued_at', { keys: [okKey()] }],
      ['an issued_at that is not an ISO UTC time', set([okKey()], 'yesterday')],
      ['an issued_at with a UTC offset instead of Z', set([okKey()], '2026-12-01T00:00:00+01:00')],
      ['no active_from', set([okKey({ active_from: undefined })])],
      ['an active_from that is not a time', set([okKey({ active_from: 'soon' })])],
      ['an active_until before active_from', withOpenKey({ active_until: '2026-11-01T00:00:00Z' })],
      ['an active_until that is not a time', withOpenKey({ active_until: 'later' })],
      ['an active_until without a Z', withOpenKey({ active_until: '2027-12-01T00:00:00' })],
      [
        'a public_key that is not canonical base64url (spare bits set)',
        set([okKey({ public_key: NON_CANONICAL })]),
      ],
      ['no key left open', set([okKey({ active_until: '2027-12-01T00:00:00Z' })])],
      ['two keys with one key_id', set([okKey(), okKey()])],
      [
        'a signed set with a short public_key',
        { payload: { type: 'keyset', ...set([okKey({ public_key: 'b' })]) } },
      ],
    ])('refuses %s, production and staging alike', (_name, pin) => {
      for (const buildEnv of ['production', 'staging']) {
        expect(() => buildWith(pin, buildEnv)).toThrow(/UGPOS_CENTRAL_ADMIN_ROOT_KEYSET/);
        // Also as base64, the form the .env carries.
        expect(() =>
          buildWith(Buffer.from(JSON.stringify(pin)).toString('base64'), buildEnv)
        ).toThrow(/UGPOS_CENTRAL_ADMIN_ROOT_KEYSET/);
      }
    });

    it('the non-canonical key is the same 32 bytes to Buffer, so only the canonical check refuses it', () => {
      expect(NON_CANONICAL).not.toBe(CANONICAL);
      expect(
        Buffer.from(NON_CANONICAL, 'base64url').equals(Buffer.from(CANONICAL, 'base64url'))
      ).toBe(true);
    });

    // What the gateway's decodePin reads, the build reads: a BOM from PowerShell 5, URL-safe base64,
    // line breaks. The .env always gets standard base64 of the JSON text.
    describe('forms of the pin the gateway accepts', () => {
      // key_id characters picked so the base64 of this JSON holds '+' and '/' and ends in '=': without
      // them the URL-safe forms would be the standard form and these cases would prove nothing.
      const json = JSON.stringify(set([okKey({ key_id: 'root???>>>' })]));
      const standard = Buffer.from(json).toString('base64');
      const urlSafe = standard.replace(/\+/g, '-').replace(/\//g, '_');
      const urlSafeUnpadded = urlSafe.replace(/=+$/, '');
      const envPin = (pin) => buildWith(pin).defaults.CENTRAL_ADMIN_ROOT_KEYSET;
      it('the URL-safe forms differ from the standard one', () => {
        expect(standard).toMatch(/\+/);
        expect(standard).toMatch(/\//);
        expect(standard).toMatch(/=$/);
        expect(urlSafe).not.toBe(standard);
        expect(urlSafeUnpadded).not.toBe(urlSafe);
        expect(urlSafe).not.toMatch(/[+/]/);
      });

      it.each([
        ['plain JSON', json],
        ['standard base64', standard],
        ['base64 with a BOM before the JSON', Buffer.from('\uFEFF' + json).toString('base64')],
        [
          'base64 with line breaks and a padded end',
          standard.replace(/(.{20})/g, '$1\r\n') + '\r\n',
        ],
        ['URL-safe base64', urlSafe],
        ['URL-safe base64 without padding', urlSafeUnpadded],
      ])('%s builds and the .env gets standard base64 of the JSON', (_name, pin) => {
        expect(envPin(pin)).toBe(standard);
        // The gateway reads back exactly the set that was checked.
        expect(decodePin(envPin(pin))).toEqual(JSON.parse(json));
      });
    });

    it('never puts the pin or a key in the message', () => {
      const secretish = 'sig-do-not-print-this-id';
      try {
        buildWith(set([okKey({ key_id: secretish, public_key: 'short' })]));
        expect.unreachable();
      } catch (e) {
        expect(String(e.message)).not.toContain(secretish);
        expect(String(e.message)).not.toContain('short');
      }
    });
  });

  it('a staging build never gets the production pin, whatever its address', () => {
    for (const url of [STAGING_LAN_URL, STAGING_HTTPS_URL, PROD_URL]) {
      const inputs = readInputs({
        ...base,
        UGPOS_BUILD_ENV: 'staging',
        UGPOS_CENTRAL_ADMIN_URL: url,
      });
      expect(inputs.defaults.CENTRAL_ADMIN_ROOT_KEYSET).toBeUndefined();
    }
  });

  it('a staging build still accepts the staging hosts', () => {
    const inputs = readInputs({
      ...base,
      UGPOS_BUILD_ENV: 'staging',
      UGPOS_CENTRAL_ADMIN_URL: STAGING_LAN_URL,
    });
    expect(inputs.defaults.CENTRAL_ADMIN_URL).toBe(STAGING_LAN_URL);
    expect(JSON.parse(installerDefaultsJson(inputs)).BUILD_ENV).toBe('staging');
  });
});
