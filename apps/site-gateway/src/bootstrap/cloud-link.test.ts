import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Fastify from 'fastify';
import Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  applyCloudLink,
  cloudLinkPath,
  getLinkState,
  isLinkedOrHandConfigured,
  setLinkState,
  CloudLinkError,
  linkToCloud,
  normalizeCloudApiUrl,
  readCloudLink,
  readCloudLinkMeta,
  recordCredentialCheck,
  tryBeginLink,
  type CloudLink,
} from './cloud-link.js';
import { registerAdminPage } from '../api/admin-page.js';
import * as dpapi from '../core/dpapi.js';
import { registerCloudLinkRoutes } from '../api/cloud-link-routes.js';
import { hasUnsyncedEvents } from '../components/outbox-status.js';
import { setLocalConfig } from '../core/local-config.js';
import { HardLockManager } from '../components/hard-lock.js';
import { DeviceAuthService, registerDeviceAuth, sha256Hex } from '../core/device-auth.js';
import { runMigrations } from '../database/migrate.js';
import { GATEWAY_AJV_OPTIONS } from '../core/gateway.js';
import { loadConfig, type Config } from '../config/index.js';

// Passthrough by default; a test makes unprotectSecret throw to prove a path never decrypts.
vi.mock('../core/dpapi.js', async (importOriginal) => {
  const real = await importOriginal<typeof import('../core/dpapi.js')>();
  return {
    ...real,
    unprotectSecret: vi.fn(real.unprotectSecret),
    protectSecret: vi.fn(real.protectSecret),
  };
});

/** Runs fn with one dpapi function replaced, then puts the real one back. */
async function withDpapi<T>(
  name: 'protectSecret' | 'unprotectSecret',
  impl: (value: string) => string,
  fn: () => Promise<T> | T
): Promise<T> {
  const mocked = vi.mocked(dpapi[name]);
  const real = await vi.importActual<typeof import('../core/dpapi.js')>('../core/dpapi.js');
  mocked.mockClear();
  mocked.mockImplementation(impl);
  try {
    return await fn();
  } finally {
    mocked.mockReset();
    mocked.mockImplementation(real[name]);
  }
}

const TENANT = '11111111-1111-4111-8111-111111111111';
const LOCATION = '22222222-2222-4222-8222-222222222222';
const DEVICE = '33333333-3333-4333-8333-333333333333';

let dataDir: string;

beforeEach(() => {
  dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cloud-link-'));
});
afterEach(() => {
  fs.rmSync(dataDir, { recursive: true, force: true });
});

function storedLink(overrides: Partial<CloudLink> = {}): CloudLink {
  return {
    cloudApiUrl: 'https://cloud.example.rs',
    deviceId: DEVICE,
    deviceCredential: 'c'.repeat(64),
    tenantId: TENANT,
    locationId: LOCATION,
    employeeAssertionPublicKey: 'ASSERTKEY',
    deviceName: 'Gateway',
    linkedAt: '2026-10-07T10:00:00.000Z',
    ...overrides,
  };
}

function writeLink(link: CloudLink = storedLink()) {
  fs.writeFileSync(cloudLinkPath(dataDir), JSON.stringify(link));
}

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

/** A cloud-api double answering by path, recording what was asked. */
function fakeCloud(routes: Record<string, () => Response | Promise<Response>>) {
  const calls: Array<{ url: string; body?: any }> = [];
  const fetchImpl = vi.fn(async (input: any, init?: any) => {
    const url = String(input);
    calls.push({ url, body: init?.body ? JSON.parse(init.body) : undefined });
    const key = Object.keys(routes).find((k) => url.endsWith(k));
    if (!key) return json(404, { message: 'not found' });
    return routes[key]();
  }) as unknown as typeof fetch;
  return { fetchImpl, calls };
}

function redeemOk(deviceType = 'site_gateway', extra: Record<string, unknown> = {}) {
  return json(201, {
    deviceId: DEVICE,
    credential: 'f'.repeat(64),
    device: { id: DEVICE, tenantId: TENANT, locationId: LOCATION, deviceType },
    activationCode: 'AKT7Q2M9XP',
    ...extra,
  });
}

describe('applyCloudLink', () => {
  it('fills an empty environment from the stored link', () => {
    writeLink();
    const env: Record<string, string | undefined> = {};
    const result = applyCloudLink(dataDir, env);
    expect(env).toMatchObject({
      DEVICE_ID: DEVICE,
      DEVICE_CREDENTIAL: 'c'.repeat(64),
      SITE_ID: DEVICE,
      TENANT_ID: TENANT,
      LOCATION_ID: LOCATION,
      CLOUD_API_URL: 'https://cloud.example.rs',
      EMPLOYEE_ASSERTION_PUBLIC_KEY: 'ASSERTKEY',
    });
    expect(result.applied).toContain('DEVICE_CREDENTIAL');
  });

  it('treats the empty strings docker-compose passes for unset variables as unset', () => {
    writeLink();
    const env: Record<string, string | undefined> = {
      DEVICE_ID: '',
      DEVICE_CREDENTIAL: '',
      TENANT_ID: '',
    };
    applyCloudLink(dataDir, env);
    expect(env.DEVICE_ID).toBe(DEVICE);
    expect(env.TENANT_ID).toBe(TENANT);
  });

  it('leaves values the operator set in the environment alone', () => {
    writeLink();
    const env: Record<string, string | undefined> = { CLOUD_API_URL: 'http://cloud-api:3000' };
    applyCloudLink(dataDir, env);
    expect(env.CLOUD_API_URL).toBe('http://cloud-api:3000');
    expect(env.DEVICE_ID).toBe(DEVICE);
  });

  it('sees CLOUD_API_URL and the assertion key the owner wrote in .env as set', () => {
    // The installer writes both into .env (installer/configure.ts). loadConfig must put .env values
    // into process.env, or this check reads them as unset and cloud-link.json overwrites them.
    writeLink();
    const keys = ['CLOUD_API_URL', 'EMPLOYEE_ASSERTION_PUBLIC_KEY', 'DATA_DIR'];
    const saved = keys.map((k) => process.env[k]);
    const cwd = process.cwd();
    keys.forEach((k) => delete process.env[k]);
    fs.writeFileSync(
      path.join(dataDir, '.env'),
      `DATA_DIR=${dataDir.replace(/\\/g, '/')}\r\nCLOUD_API_URL=http://lan-cloud:3000\r\nEMPLOYEE_ASSERTION_PUBLIC_KEY=ENVKEY\r\n`
    );
    try {
      process.chdir(dataDir);
      loadConfig();
      const result = applyCloudLink(dataDir);
      expect(process.env.CLOUD_API_URL).toBe('http://lan-cloud:3000');
      expect(process.env.EMPLOYEE_ASSERTION_PUBLIC_KEY).toBe('ENVKEY');
      expect(result.applied).not.toContain('CLOUD_API_URL');
      expect(result.applied).toContain('DEVICE_ID');
    } finally {
      process.chdir(cwd);
      keys.forEach((k, i) => {
        if (saved[i] === undefined) delete process.env[k];
        else process.env[k] = saved[i];
      });
      ['DEVICE_ID', 'DEVICE_CREDENTIAL', 'SITE_ID', 'TENANT_ID', 'LOCATION_ID'].forEach(
        (k) => delete process.env[k]
      );
    }
  });

  it('takes tenant and location from the link even when the environment names others', () => {
    writeLink();
    const env: Record<string, string | undefined> = {
      TENANT_ID: 'tenant-from-compose',
      LOCATION_ID: 'other-location',
    };
    applyCloudLink(dataDir, env);
    expect(env.TENANT_ID).toBe(TENANT);
    expect(env.LOCATION_ID).toBe(LOCATION);
  });

  it('replaces a hand-set env identity with the stored one, whole', () => {
    writeLink();
    const env: Record<string, string | undefined> = {
      DEVICE_ID: 'env-device',
      DEVICE_CREDENTIAL: 'env-credential',
      SITE_ID: 'env-site',
    };
    const result = applyCloudLink(dataDir, env);
    expect(env).toMatchObject({
      DEVICE_ID: DEVICE,
      DEVICE_CREDENTIAL: 'c'.repeat(64),
      SITE_ID: DEVICE,
      TENANT_ID: TENANT,
    });
    expect(result.replacedEnvIdentity).toBe('env-device');
  });

  it('runs unlinked, with a reason, when the file is corrupt', () => {
    fs.writeFileSync(cloudLinkPath(dataDir), '{not json');
    const env: Record<string, string | undefined> = {};
    const result = applyCloudLink(dataDir, env);
    expect(env.DEVICE_ID).toBeUndefined();
    expect(result.skipped).toMatch(/unreadable/);
  });

  it('notes, once, a link stored before the names were kept, and invents none', () => {
    writeLink();
    const result = applyCloudLink(dataDir, {});
    expect(result.namesNote).toMatch(/no restaurant name/);
    expect(readCloudLink(dataDir)?.restaurantName).toBeUndefined();
  });

  it('has no note when the link carries the names', () => {
    writeLink(storedLink({ restaurantName: 'Dunja', locationName: 'Centar' }));
    expect(applyCloudLink(dataDir, {}).namesNote).toBeUndefined();
  });
});

describe('a stored credential that cannot be opened (another machine, a damaged file)', () => {
  const NEW_DEVICE = '44444444-4444-4444-8444-444444444444';
  const failUnprotect = () => {
    throw new Error('DPAPI ne može da otvori sačuvani kredencijal');
  };

  it('is told apart from a corrupt file, and applies no identity', async () => {
    writeLink(storedLink({ deviceCredential: 'dpapi:v1:AAAA' }));
    const env: Record<string, string | undefined> = {};
    const result = await withDpapi('unprotectSecret', failUnprotect, () =>
      applyCloudLink(dataDir, env)
    );
    expect(result.credentialUnreadable).toBe(true);
    expect(result.skipped).toMatch(/DPAPI/);
    expect(env.DEVICE_ID).toBeUndefined();
    expect(env.DEVICE_CREDENTIAL).toBeUndefined();

    // A corrupt file is not "needs a new code": its tenant could not be read for the guard.
    fs.writeFileSync(cloudLinkPath(dataDir), '{not json');
    expect(applyCloudLink(dataDir, {}).credentialUnreadable).toBeUndefined();
  });

  it('is not linked: the state says relink, and a new code links again with the same-tenant guard', async () => {
    writeLink(storedLink({ deviceCredential: 'dpapi:v1:AAAA' }));
    const db = new Database(':memory:');
    runMigrations(db);
    const result = await withDpapi('unprotectSecret', failUnprotect, () =>
      applyCloudLink(dataDir, {})
    );
    recordCredentialCheck(db, result.credentialUnreadable === true);
    expect(getLinkState(dataDir, db)).toBe('relink');
    expect(isLinkedOrHandConfigured(dataDir, db, {})).toBe(false);

    db.prepare(
      `INSERT INTO outbox (id, aggregate_type, aggregate_id, event_type, payload)
       VALUES ('evt-1', 'order', 'agg-1', 'payment.recorded', '{}')`
    ).run();
    const { fetchImpl, calls } = fakeCloud({
      '/devices/pairing-codes/redeem': () =>
        json(201, {
          deviceId: NEW_DEVICE,
          credential: 'e'.repeat(64),
          device: {
            id: NEW_DEVICE,
            tenantId: TENANT,
            locationId: LOCATION,
            deviceType: 'site_gateway',
          },
        }),
      '/devices/trust-keys': () => json(200, { employeeAssertion: { publicKey: 'K' } }),
    });
    const linked = await linkToCloud({
      dataDir,
      db,
      cloudApiUrl: 'https://c.rs',
      code: 'K7QM4XP2RA',
      name: 'G',
      fetchImpl,
    });
    expect(linked.link.deviceId).toBe(NEW_DEVICE);
    // The tenant was read without decrypting anything, and guards the unsent receipts.
    expect(calls[0].body).toMatchObject({ expectedTenantId: TENANT });
    expect(readCloudLinkMeta(dataDir)?.deviceId).toBe(NEW_DEVICE);
    expect(fs.readdirSync(dataDir).some((f) => f.startsWith('cloud-link.revoked-'))).toBe(true);
    // Linked again, and a second code cannot replace it in the moment before the restart.
    expect(getLinkState(dataDir, db)).toBe('linked');
  });

  it('the mark is set and cleared at each start, and never hides a revocation', () => {
    writeLink();
    const db = new Database(':memory:');
    runMigrations(db);
    recordCredentialCheck(db, true);
    expect(getLinkState(dataDir, db)).toBe('relink');
    recordCredentialCheck(db, false);
    expect(getLinkState(dataDir, db)).toBe('linked');
    setLinkState(db, 'revoked');
    recordCredentialCheck(db, true);
    expect(getLinkState(dataDir, db)).toBe('revoked');
  });
});

describe('a credential stored in clear by an older version', () => {
  it('is rewritten protected at startup, and the identity still applies', async () => {
    writeLink();
    const env: Record<string, string | undefined> = {};
    const result = await withDpapi(
      'protectSecret',
      (v) => 'dpapi:v1:' + Buffer.from(v).toString('base64'),
      () => applyCloudLink(dataDir, env)
    );
    const onDisk = JSON.parse(fs.readFileSync(cloudLinkPath(dataDir), 'utf8'));
    expect(onDisk.deviceCredential).toBe(
      'dpapi:v1:' + Buffer.from('c'.repeat(64)).toString('base64')
    );
    expect(JSON.stringify(onDisk)).not.toContain('c'.repeat(64));
    // Everything else in the file is kept as it was.
    expect(onDisk).toMatchObject({ deviceId: DEVICE, tenantId: TENANT, locationId: LOCATION });
    expect(env.DEVICE_CREDENTIAL).toBe('c'.repeat(64));
    expect(result.protectNote).toMatch(/protected/);
    expect(result.protectNote).not.toContain('c'.repeat(64));
    expect(fs.readdirSync(dataDir)).toEqual(['cloud-link.json']);
  });

  it('a failure to protect only notes it and leaves the file as it was', async () => {
    writeLink();
    const before = fs.readFileSync(cloudLinkPath(dataDir), 'utf8');
    const env: Record<string, string | undefined> = {};
    const result = await withDpapi(
      'protectSecret',
      () => {
        throw new Error('DPAPI nije uspeo');
      },
      () => applyCloudLink(dataDir, env)
    );
    expect(fs.readFileSync(cloudLinkPath(dataDir), 'utf8')).toBe(before);
    expect(env.DEVICE_CREDENTIAL).toBe('c'.repeat(64));
    expect(result.protectNote).toMatch(/could not/);
    expect(fs.readdirSync(dataDir)).toEqual(['cloud-link.json']);
  });

  it('off Windows (protect is the identity) nothing is rewritten', async () => {
    writeLink();
    const before = fs.readFileSync(cloudLinkPath(dataDir), 'utf8');
    const result = await withDpapi(
      'protectSecret',
      (v) => v,
      () => applyCloudLink(dataDir, {})
    );
    expect(fs.readFileSync(cloudLinkPath(dataDir), 'utf8')).toBe(before);
    expect(result.protectNote).toBeUndefined();
  });
});

describe('normalizeCloudApiUrl', () => {
  it('accepts the origin with or without the api prefix and trailing slash', () => {
    expect(normalizeCloudApiUrl('https://pos.example.rs/')).toBe('https://pos.example.rs');
    expect(normalizeCloudApiUrl(' https://pos.example.rs/api/v1/ ')).toBe('https://pos.example.rs');
  });

  it('refuses something that is not an http(s) address', () => {
    expect(() => normalizeCloudApiUrl('pos.example.rs')).toThrow(CloudLinkError);
    expect(() => normalizeCloudApiUrl('ftp://pos.example.rs')).toThrow(CloudLinkError);
  });
});

describe('linkToCloud', () => {
  it('does not spend the code at the cloud when DPAPI cannot protect a credential here', async () => {
    const { fetchImpl, calls } = fakeCloud({
      '/devices/pairing-codes/redeem': () => redeemOk(),
      '/devices/trust-keys': () => json(200, { employeeAssertion: { publicKey: 'K' } }),
    });
    const err: any = await withDpapi(
      'protectSecret',
      () => {
        throw new Error('DPAPI nije uspeo da zaštiti kredencijal: Access denied');
      },
      () =>
        linkToCloud({
          dataDir,
          cloudApiUrl: 'https://cloud.example.rs',
          code: 'K7QM4XP2RA',
          name: 'G',
          fetchImpl,
        }).catch((e) => e)
    );
    expect(err).toBeInstanceOf(CloudLinkError);
    expect(err.message).toMatch(/Kod nije iskorišćen/);
    expect(err.message).toMatch(/Access denied/);
    expect(calls).toHaveLength(0);
    expect(fs.existsSync(cloudLinkPath(dataDir))).toBe(false);
  });

  it('redeems the code as this gateway and stores the identity privately', async () => {
    const { fetchImpl, calls } = fakeCloud({
      '/devices/pairing-codes/redeem': () => redeemOk(),
      '/devices/trust-keys': () =>
        json(200, { employeeAssertion: { keyId: 'ea1', publicKey: 'ASSERT1' } }),
    });

    const result = await linkToCloud({
      dataDir,
      cloudApiUrl: 'https://cloud.example.rs/',
      code: ' k7qm-4xp2ra ',
      name: 'Gateway sala',
      fetchImpl,
      activateLicence: async () => ({ ok: true }),
    });

    expect(calls[0].url).toBe('https://cloud.example.rs/api/v1/devices/pairing-codes/redeem');
    expect(calls[0].body).toMatchObject({ code: 'K7QM4XP2RA', name: 'Gateway sala' });
    expect(result.warnings).toEqual([]);
    expect(readCloudLink(dataDir)).toMatchObject({
      deviceId: DEVICE,
      deviceCredential: 'f'.repeat(64),
      tenantId: TENANT,
      locationId: LOCATION,
      employeeAssertionPublicKey: 'ASSERT1',
      cloudApiUrl: 'https://cloud.example.rs',
    });
    // The activation code is a secret for the licence step only; it is never kept in the link.
    expect(fs.readFileSync(cloudLinkPath(dataDir), 'utf8')).not.toContain('AKT7Q2M9XP');
    // On Windows the credential on disk is DPAPI-protected; readCloudLink gives the plain one back.
    if (process.platform === 'win32') {
      const onDisk = JSON.parse(fs.readFileSync(cloudLinkPath(dataDir), 'utf8'));
      expect(onDisk.deviceCredential.startsWith('dpapi:v1:')).toBe(true);
      expect(JSON.stringify(onDisk)).not.toContain('f'.repeat(64));
    }
    if (process.platform !== 'win32') {
      expect(fs.statSync(cloudLinkPath(dataDir)).mode & 0o077).toBe(0);
    }
    // No temp file is left next to it.
    expect(fs.readdirSync(dataDir)).toEqual(['cloud-link.json']);
  });

  it('refuses a code minted for another kind of device and stores nothing', async () => {
    const { fetchImpl } = fakeCloud({
      '/devices/pairing-codes/redeem': () => redeemOk('pos'),
    });
    await expect(
      linkToCloud({ dataDir, cloudApiUrl: 'https://c.rs', code: 'X', name: 'G', fetchImpl })
    ).rejects.toThrow(/drugi tip uređaja \(pos\)/);
    expect(readCloudLink(dataDir)).toBeNull();
  });

  it.each([
    ['Pairing code has expired', /istekao/],
    ['Pairing code has already been used', /već iskorišćen/],
    ['Invalid pairing code', /nije ispravan/],
  ])('explains "%s" in Serbian', async (message, expected) => {
    const { fetchImpl } = fakeCloud({
      '/devices/pairing-codes/redeem': () => json(400, { statusCode: 400, message }),
    });
    await expect(
      linkToCloud({ dataDir, cloudApiUrl: 'https://c.rs', code: 'X', name: 'G', fetchImpl })
    ).rejects.toThrow(expected);
    expect(readCloudLink(dataDir)).toBeNull();
  });

  it('says the cloud is unreachable when the request never gets an answer', async () => {
    const fetchImpl = vi.fn(async () => {
      throw new TypeError('fetch failed');
    }) as unknown as typeof fetch;
    await expect(
      linkToCloud({ dataDir, cloudApiUrl: 'https://c.rs', code: 'X', name: 'G', fetchImpl })
    ).rejects.toMatchObject({ status: 502, message: expect.stringMatching(/nije dostupan/) });
  });

  it('does not redeem a second code once linked', async () => {
    writeLink();
    const { fetchImpl, calls } = fakeCloud({ '/devices/pairing-codes/redeem': () => redeemOk() });
    await expect(
      linkToCloud({ dataDir, cloudApiUrl: 'https://c.rs', code: 'X', name: 'G', fetchImpl })
    ).rejects.toMatchObject({ status: 409 });
    expect(calls).toHaveLength(0);
  });

  // Task 10: the redeem answer carries the installation activation code from Centralni admin.
  it('activates the licence with the code the redeem returned', async () => {
    const { fetchImpl } = fakeCloud({
      '/devices/pairing-codes/redeem': () => redeemOk(),
      '/devices/trust-keys': () =>
        json(200, { employeeAssertion: { keyId: 'ea1', publicKey: 'ASSERT' } }),
    });
    const activateLicence = vi.fn(async () => ({ ok: true as const }));
    const result = await linkToCloud({
      dataDir,
      cloudApiUrl: 'https://c.rs',
      code: 'X',
      name: 'G',
      fetchImpl,
      activateLicence,
    });
    expect(activateLicence).toHaveBeenCalledWith('AKT7Q2M9XP');
    expect(result.licenceActivated).toBe(true);
    expect(result.warnings).toEqual([]);
  });

  it('links but warns, unlicensed, when the cloud could not get an activation code', async () => {
    const { fetchImpl } = fakeCloud({
      '/devices/pairing-codes/redeem': () =>
        redeemOk('site_gateway', {
          activationCode: undefined,
          activationCodeError: 'Centralni admin trenutno nije dostupan.',
        }),
    });
    const activateLicence = vi.fn();
    const result = await linkToCloud({
      dataDir,
      cloudApiUrl: 'https://c.rs',
      code: 'X',
      name: 'G',
      fetchImpl,
      activateLicence,
    });
    expect(activateLicence).not.toHaveBeenCalled();
    expect(result.licenceActivated).toBe(false);
    expect(readCloudLink(dataDir)?.deviceId).toBe(DEVICE);
    expect(result.warnings.join(' ')).toMatch(/Licenca nije aktivirana.*nije dostupan/);
  });

  it('links but warns when the activation itself fails: the device pairing is not lost', async () => {
    const { fetchImpl } = fakeCloud({ '/devices/pairing-codes/redeem': () => redeemOk() });
    const result = await linkToCloud({
      dataDir,
      cloudApiUrl: 'https://c.rs',
      code: 'X',
      name: 'G',
      fetchImpl,
      activateLicence: async () => ({
        ok: false,
        retryable: true,
        message: 'Centralni admin nije dostupan; gateway će pokušati ponovo.',
      }),
    });
    expect(readCloudLink(dataDir)?.deviceCredential).toBe('f'.repeat(64));
    expect(result.licenceActivated).toBe(false);
    expect(result.warnings.join(' ')).toMatch(/Licenca nije aktivirana.*pokušati ponovo/);
  });

  it('links anyway but warns when the assertion key cannot be fetched', async () => {
    const { fetchImpl } = fakeCloud({
      '/devices/pairing-codes/redeem': () => redeemOk(),
      '/devices/trust-keys': () => json(503, { message: 'no key' }),
    });
    const result = await linkToCloud({
      dataDir,
      cloudApiUrl: 'https://c.rs',
      code: 'X',
      name: 'G',
      fetchImpl,
      activateLicence: async () => ({ ok: true }),
    });
    expect(result.link.employeeAssertionPublicKey).toBeNull();
    expect(result.warnings.join(' ')).toMatch(/EMPLOYEE_ASSERTION_PUBLIC_KEY/);
  });
});

describe('linkToCloud with an announcement', () => {
  // Source of the pair: cloud-api locate.service.spec.ts ("fingerprintOf" case) computes the same.
  const SECRET = 'ab'.repeat(32);
  const FINGERPRINT = 'H4B5';

  it('presents the announcement it made, and keeps the name of the restaurant', async () => {
    const { fetchImpl, calls } = fakeCloud({
      '/devices/pairing-codes/redeem': () =>
        redeemOk('site_gateway', { restaurantName: 'Kafana Centar' }),
      '/devices/trust-keys': () => json(200, { employeeAssertion: { publicKey: 'K' } }),
    });
    await linkToCloud({
      dataDir,
      cloudApiUrl: 'https://c.rs',
      code: 'K7QM4XP2RA',
      name: 'G',
      announce: { id: 'a'.repeat(32), secret: SECRET },
      fetchImpl,
    });
    expect(calls[0].body).toMatchObject({ announceId: 'a'.repeat(32), announceSecret: SECRET });
    expect(readCloudLink(dataDir)?.restaurantName).toBe('Kafana Centar');
  });

  it('keeps the location name the cloud answered with, for a code-only link', async () => {
    const { fetchImpl } = fakeCloud({
      '/devices/pairing-codes/redeem': () =>
        redeemOk('site_gateway', { restaurantName: 'Kafana Centar', locationName: 'Sala' }),
      '/devices/trust-keys': () => json(200, { employeeAssertion: { publicKey: 'K' } }),
    });
    await linkToCloud({ dataDir, cloudApiUrl: 'https://c.rs', code: 'X', name: 'G', fetchImpl });
    expect(readCloudLink(dataDir)).toMatchObject({
      restaurantName: 'Kafana Centar',
      locationName: 'Sala',
    });
  });

  it('says honestly that the code was picked for another gateway, and stays unlinked', async () => {
    const { fetchImpl } = fakeCloud({
      '/devices/pairing-codes/redeem': () =>
        json(400, { code: 'GATEWAY_MISMATCH', message: 'Ovaj kod je vezan za drugi gateway.' }),
    });
    const attempt = linkToCloud({
      dataDir,
      cloudApiUrl: 'https://c.rs',
      code: 'K7QM4XP2RA',
      name: 'G',
      announce: { id: 'a'.repeat(32), secret: SECRET },
      fetchImpl,
    });
    await expect(attempt).rejects.toMatchObject({
      status: 400,
      message:
        'Ovaj kod je izabran za drugi gateway. U Upravljanju lokalom izaberite ovaj gateway ' +
        `(oznaka ${FINGERPRINT}) ili napravite novi kod.`,
    });
    expect(fs.existsSync(cloudLinkPath(dataDir))).toBe(false);
  });

  it("passes the cloud's kind through: picked for another gateway is OTHER_GATEWAY", async () => {
    const { fetchImpl } = fakeCloud({
      // device.service.ts claimPairingCode: the BadRequestException body as Nest sends it.
      '/devices/pairing-codes/redeem': () =>
        json(400, {
          code: 'GATEWAY_MISMATCH',
          kind: 'OTHER_GATEWAY',
          message: 'Ovaj kod je vezan za drugi gateway od onog koji je izabran u čarobnjaku.',
        }),
    });
    await expect(
      linkToCloud({
        dataDir,
        cloudApiUrl: 'https://c.rs',
        code: 'K7QM4XP2RA',
        name: 'G',
        announce: { id: 'a'.repeat(32), secret: SECRET },
        fetchImpl,
      })
    ).rejects.toMatchObject({ status: 400, code: 'GATEWAY_MISMATCH', kind: 'OTHER_GATEWAY' });
  });

  it('a code whose gateway is not picked yet says so, with the kind the setup page waits on', async () => {
    const { fetchImpl } = fakeCloud({
      '/devices/pairing-codes/redeem': () =>
        json(400, {
          code: 'GATEWAY_MISMATCH',
          kind: 'NOT_PICKED',
          message: 'Gateway za ovaj kod nije izabran u čarobnjaku.',
        }),
    });
    await expect(
      linkToCloud({
        dataDir,
        cloudApiUrl: 'https://c.rs',
        code: 'K7QM4XP2RA',
        name: 'G',
        announce: { id: 'a'.repeat(32), secret: SECRET },
        fetchImpl,
      })
    ).rejects.toMatchObject({
      status: 400,
      code: 'GATEWAY_MISMATCH',
      kind: 'NOT_PICKED',
      message:
        'Gateway za ovaj kod još nije izabran u Upravljanju lokalom. Izaberite ovaj gateway ' +
        `(oznaka ${FINGERPRINT}) u čarobnjaku.`,
    });
    expect(fs.existsSync(cloudLinkPath(dataDir))).toBe(false);
  });

  it('sends no announcement fields when it never announced', async () => {
    const { fetchImpl, calls } = fakeCloud({
      '/devices/pairing-codes/redeem': () => redeemOk(),
      '/devices/trust-keys': () => json(200, { employeeAssertion: { publicKey: 'K' } }),
    });
    await linkToCloud({ dataDir, cloudApiUrl: 'https://c.rs', code: 'X', name: 'G', fetchImpl });
    expect(calls[0].body).not.toHaveProperty('announceId');
    expect(calls[0].body).not.toHaveProperty('announceSecret');
  });
});

describe('linkToCloud: linking a revoked gateway again', () => {
  const OTHER_TENANT = '99999999-9999-4999-8999-999999999999';
  const NEW_DEVICE = '44444444-4444-4444-8444-444444444444';
  const TENANT_MISMATCH_TEXT =
    'Na ovom gateway-u ima neposlatih računa — povežite ga ponovo sa istim lokalom.';
  let db: Database.Database;

  beforeEach(() => {
    db = new Database(':memory:');
    runMigrations(db);
    writeLink();
    setLinkState(db, 'revoked');
  });

  function addUnsynced(n: number) {
    for (let i = 0; i < n; i++) {
      db.prepare(
        `INSERT INTO outbox (id, aggregate_type, aggregate_id, event_type, payload)
         VALUES (?, 'order', ?, 'payment.recorded', '{}')`
      ).run(`evt-${i}`, `agg-${i}`);
    }
  }
  const outboxCount = () =>
    (db.prepare('SELECT COUNT(*) AS n FROM outbox').get() as { n: number }).n;

  function redeemFor(tenantId: string) {
    return json(201, {
      deviceId: NEW_DEVICE,
      credential: 'e'.repeat(64),
      device: { id: NEW_DEVICE, tenantId, locationId: LOCATION, deviceType: 'site_gateway' },
      activationCode: 'AKT7Q2M9XP',
    });
  }
  const trustKeys = () => json(200, { employeeAssertion: { publicKey: 'K' } });
  const relink = (fetchImpl: typeof fetch) =>
    linkToCloud({
      dataDir,
      db,
      cloudApiUrl: 'https://c.rs',
      code: 'K7QM4XP2RA',
      name: 'G',
      fetchImpl,
    });
  const files = () => fs.readdirSync(dataDir).sort();

  it('re-link to the same tenant keeps the outbox', async () => {
    addUnsynced(2);
    const before = fs.readFileSync(cloudLinkPath(dataDir), 'utf8');
    const { fetchImpl, calls } = fakeCloud({
      '/devices/pairing-codes/redeem': () => redeemFor(TENANT),
      '/devices/trust-keys': trustKeys,
    });

    await relink(fetchImpl);

    // The cloud is told which restaurant the unsent receipts belong to.
    expect(calls[0].body).toMatchObject({ expectedTenantId: TENANT });
    expect(outboxCount()).toBe(2);
    expect(readCloudLink(dataDir)?.deviceId).toBe(NEW_DEVICE);
    expect(getLinkState(dataDir, db)).toBe('linked');
    // The old link is kept under a name that records when it was replaced.
    const archived = files().filter((f) => /^cloud-link\.revoked-.+\.json$/.test(f));
    expect(archived).toHaveLength(1);
    expect(fs.readFileSync(path.join(dataDir, archived[0]), 'utf8')).toBe(before);
  });

  it('re-link to another tenant with unsynced events is refused and the old link stays', async () => {
    addUnsynced(3);
    const before = fs.readFileSync(cloudLinkPath(dataDir), 'utf8');
    const { fetchImpl, calls } = fakeCloud({
      '/devices/pairing-codes/redeem': () =>
        json(400, { code: 'TENANT_MISMATCH', message: 'Ovaj kod je za drugi lokal.' }),
    });

    await expect(relink(fetchImpl)).rejects.toMatchObject({ message: TENANT_MISMATCH_TEXT });

    expect(calls[0].body).toMatchObject({ expectedTenantId: TENANT });
    expect(fs.readFileSync(cloudLinkPath(dataDir), 'utf8')).toBe(before);
    expect(files()).toEqual(['cloud-link.json']);
    expect(getLinkState(dataDir, db)).toBe('revoked');
    expect(outboxCount()).toBe(3);
  });

  it('re-link to another tenant with an empty outbox succeeds', async () => {
    const { fetchImpl, calls } = fakeCloud({
      '/devices/pairing-codes/redeem': () => redeemFor(OTHER_TENANT),
      '/devices/trust-keys': trustKeys,
    });

    await relink(fetchImpl);

    // Nothing unsent, so nothing to protect: the guard is not asked for.
    expect(calls[0].body).not.toHaveProperty('expectedTenantId');
    expect(readCloudLink(dataDir)?.tenantId).toBe(OTHER_TENANT);
    expect(getLinkState(dataDir, db)).toBe('linked');
  });

  it('counts a dead-lettered event as unsynced, and ignores one the cloud accepted', async () => {
    db.prepare(
      `INSERT INTO outbox (id, aggregate_type, aggregate_id, event_type, payload, processed_at)
       VALUES ('done', 'order', 'a', 'x', '{}', datetime('now'))`
    ).run();
    expect(hasUnsyncedEvents(db)).toBe(false);
    db.prepare(
      `INSERT INTO outbox (id, aggregate_type, aggregate_id, event_type, payload, dead_lettered_at)
       VALUES ('dead', 'order', 'b', 'x', '{}', datetime('now'))`
    ).run();
    expect(hasUnsyncedEvents(db)).toBe(true);
  });

  it('keeps the old link file when the code is refused: it is replaced only after a redeem', async () => {
    const before = fs.readFileSync(cloudLinkPath(dataDir), 'utf8');
    const { fetchImpl } = fakeCloud({
      '/devices/pairing-codes/redeem': () => json(400, { message: 'Invalid pairing code' }),
    });

    await expect(relink(fetchImpl)).rejects.toMatchObject({ status: 400 });

    expect(fs.readFileSync(cloudLinkPath(dataDir), 'utf8')).toBe(before);
    expect(files()).toEqual(['cloud-link.json']);
    expect(getLinkState(dataDir, db)).toBe('revoked');
  });

  it('a gateway that is linked and not revoked still refuses a second code', async () => {
    setLinkState(db, 'linked');
    const { fetchImpl, calls } = fakeCloud({
      '/devices/pairing-codes/redeem': () => redeemFor(TENANT),
    });
    await expect(relink(fetchImpl)).rejects.toMatchObject({ status: 409 });
    expect(calls).toHaveLength(0);
  });
});

describe('link state', () => {
  it('is unlinked without a file, linked with one, revoked when the heartbeat said so', () => {
    const db = new Database(':memory:');
    runMigrations(db);
    expect(getLinkState(dataDir, db)).toBe('unlinked');
    writeLink();
    expect(getLinkState(dataDir, db)).toBe('linked');
    setLinkState(db, 'revoked');
    expect(getLinkState(dataDir, db)).toBe('revoked');
    // A stray revoked flag with no file is simply unlinked.
    fs.rmSync(cloudLinkPath(dataDir));
    expect(getLinkState(dataDir, db)).toBe('unlinked');
  });
});

describe('cloud-link routes', () => {
  const ADMIN_TOKEN = 'operator-token-123';
  const TILL = 'till-1';
  const TILL_CREDENTIAL = 'd'.repeat(64);

  async function makeApp(configOverrides: Partial<Config> = {}, link?: any) {
    const db = new Database(':memory:');
    runMigrations(db);
    db.prepare(
      `INSERT INTO device (id, site_id, name, credential_hash, tenant_id, location_id, status)
       VALUES (?, 'site', 'Kasa', ?, ?, ?, 'active')`
    ).run(TILL, sha256Hex(TILL_CREDENTIAL), TENANT, LOCATION);
    const logger = { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} } as any;
    const app = Fastify({ ajv: { customOptions: { ...GATEWAY_AJV_OPTIONS } } });
    const onLinked = vi.fn();
    const config = {
      dataDir,
      CLOUD_API_URL: 'http://cloud-api:3000',
      ...configOverrides,
    } as unknown as Config;
    registerDeviceAuth(app, new DeviceAuthService(db, logger), logger, {
      adminToken: ADMIN_TOKEN,
      // The same predicate main.ts hands the hook.
      isLinked: () => isLinkedOrHandConfigured(dataDir, db, config),
    });
    const activateLicence = vi.fn(async () => ({ ok: true as const }));
    registerCloudLinkRoutes(app, { config, logger, onLinked, link, activateLicence, db });
    await app.ready();
    return { app, db, onLinked, activateLicence };
  }

  const admin = { 'x-gateway-admin-token': ADMIN_TOKEN };

  it('the status of the link is closed to anyone without the admin token', async () => {
    const { app } = await makeApp();
    const get = await app.inject({ method: 'GET', url: '/api/cloud-link' });
    expect(get.statusCode).toBe(401);
  });

  it('POST /api/cloud-link needs no token while unlinked', async () => {
    const link = vi.fn(async () => ({ link: storedLink(), warnings: [], licenceActivated: true }));
    const { app } = await makeApp({}, link);
    const res = await app.inject({
      method: 'POST',
      url: '/api/cloud-link',
      payload: { code: 'K7QM4XP2RA' },
    });
    expect(res.statusCode).toBe(201);
    expect(link).toHaveBeenCalledTimes(1);
  });

  it('POST /api/cloud-link does not redeem while another link (the claim watcher) is in flight', async () => {
    const link = vi.fn(async () => ({ link: storedLink(), warnings: [], licenceActivated: true }));
    const { app } = await makeApp({}, link);
    const release = tryBeginLink();
    expect(release).not.toBeNull();
    try {
      const res = await app.inject({
        method: 'POST',
        url: '/api/cloud-link',
        payload: { code: 'K7QM4XP2RA' },
      });
      expect(res.statusCode).toBe(409);
      expect(res.json().error.code).toBe('LINK_IN_PROGRESS');
      expect(link).not.toHaveBeenCalled();
    } finally {
      release!();
    }
    // The guard is released again: a later request goes through.
    const after = await app.inject({
      method: 'POST',
      url: '/api/cloud-link',
      payload: { code: 'K7QM4XP2RA' },
    });
    expect(after.statusCode).toBe(201);
  });

  it('POST /api/cloud-link is 401 without a token once linked, and 409 with one', async () => {
    writeLink();
    const link = vi.fn();
    const { app } = await makeApp({}, link);
    const without = await app.inject({
      method: 'POST',
      url: '/api/cloud-link',
      payload: { code: 'X' },
    });
    expect(without.statusCode).toBe(401);
    const withToken = await app.inject({
      method: 'POST',
      url: '/api/cloud-link',
      headers: admin,
      payload: { code: 'X' },
    });
    expect(withToken.statusCode).toBe(409);
    expect(link).not.toHaveBeenCalled();
  });

  it("without the token the cloud address is the configured one, never the body's", async () => {
    const link = vi.fn(async () => ({ link: storedLink(), warnings: [], licenceActivated: true }));
    const { app } = await makeApp({}, link);
    const res = await app.inject({
      method: 'POST',
      url: '/api/cloud-link',
      payload: { code: 'K7QM4XP2RA', cloudApiUrl: 'http://attacker.example' },
    });
    expect(res.statusCode).toBe(201);
    expect(link).toHaveBeenCalledTimes(1);
    const input = (link.mock.calls[0] as unknown as [{ cloudApiUrl: string }])[0];
    expect(input.cloudApiUrl).toBe('http://cloud-api:3000');
  });

  it('a revoked gateway cannot be pointed at another cloud without the token either', async () => {
    writeLink();
    const link = vi.fn(async () => ({ link: storedLink(), warnings: [], licenceActivated: true }));
    const { app, db } = await makeApp({}, link);
    setLinkState(db, 'revoked');
    await app.inject({
      method: 'POST',
      url: '/api/cloud-link',
      payload: { code: 'K7QM4XP2RA', cloudApiUrl: 'http://attacker.example' },
    });
    const input = (link.mock.calls[0] as unknown as [{ cloudApiUrl: string }])[0];
    expect(input.cloudApiUrl).toBe('http://cloud-api:3000');
  });

  it('POST /api/cloud-link passes a mismatch kind through to the setup page', async () => {
    const link = vi.fn(async () => {
      throw new CloudLinkError('Čeka se izbor.', 400, 'GATEWAY_MISMATCH', 'NOT_PICKED');
    });
    const { app } = await makeApp({}, link);
    const res = await app.inject({
      method: 'POST',
      url: '/api/cloud-link',
      payload: { code: 'K7QM4XP2RA' },
    });
    expect(res.statusCode).toBe(400);
    expect(res.json()).toEqual({
      error: { code: 'GATEWAY_MISMATCH', kind: 'NOT_PICKED', message: 'Čeka se izbor.' },
    });
  });

  it('without the token the names in the body are ignored', async () => {
    const link = vi.fn(async () => ({ link: storedLink(), warnings: [], licenceActivated: true }));
    const { app } = await makeApp({}, link);
    await app.inject({
      method: 'POST',
      url: '/api/cloud-link',
      payload: { code: 'K7QM4XP2RA', name: 'Lažni naziv', locationName: 'Lažni lokal' },
    });
    expect(link).toHaveBeenCalledWith(
      expect.objectContaining({ name: 'Gateway', locationName: undefined })
    );
  });

  it('without the token and without a configured cloud address it refuses, in Serbian', async () => {
    const link = vi.fn();
    const { app } = await makeApp({ CLOUD_API_URL: undefined } as any, link);
    const res = await app.inject({
      method: 'POST',
      url: '/api/cloud-link',
      payload: { code: 'K7QM4XP2RA', cloudApiUrl: 'http://attacker.example' },
    });
    expect(res.statusCode).toBe(400);
    expect(res.json().error.message).toMatch(/Adresa oblaka nije podešena/);
    expect(link).not.toHaveBeenCalled();
  });

  it('with the token the operator chooses the address and the names, even while unlinked', async () => {
    const link = vi.fn(async () => ({ link: storedLink(), warnings: [], licenceActivated: true }));
    const { app } = await makeApp({}, link);
    await app.inject({
      method: 'POST',
      url: '/api/cloud-link',
      headers: admin,
      payload: {
        code: 'K7QM4XP2RA',
        cloudApiUrl: 'https://other.example.rs',
        name: 'Gateway šank',
        locationName: 'Šank',
      },
    });
    expect(link).toHaveBeenCalledWith(
      expect.objectContaining({
        cloudApiUrl: 'https://other.example.rs',
        name: 'Gateway šank',
        locationName: 'Šank',
      })
    );
  });

  it('a revoked gateway accepts a code without a token', async () => {
    writeLink();
    const link = vi.fn(async () => ({ link: storedLink(), warnings: [], licenceActivated: true }));
    const { app, db } = await makeApp({ DEVICE_ID: DEVICE, DEVICE_CREDENTIAL: 'x' } as any, link);
    setLinkState(db, 'revoked');
    const res = await app.inject({
      method: 'POST',
      url: '/api/cloud-link',
      payload: { code: 'K7QM4XP2RA' },
    });
    expect(res.statusCode).toBe(201);
    expect(link).toHaveBeenCalledTimes(1);
  });

  it('a gateway configured by hand (identity in the environment, no link file) still needs the token', async () => {
    const link = vi.fn();
    const { app } = await makeApp({ DEVICE_ID: 'env-device', DEVICE_CREDENTIAL: 'x' } as any, link);
    const res = await app.inject({
      method: 'POST',
      url: '/api/cloud-link',
      payload: { code: 'X' },
    });
    expect(res.statusCode).toBe(401);
    expect(link).not.toHaveBeenCalled();
  });

  it('is closed to a paired till too: linking picks the tenant money is written into', async () => {
    writeLink();
    const link = vi.fn();
    const { app } = await makeApp({}, link);
    const till = { 'x-device-id': TILL, 'x-device-credential': TILL_CREDENTIAL };
    const get = await app.inject({ method: 'GET', url: '/api/cloud-link', headers: till });
    const post = await app.inject({
      method: 'POST',
      url: '/api/cloud-link',
      headers: till,
      payload: { code: 'X' },
    });
    expect(get.statusCode).toBe(401);
    expect(post.statusCode).toBe(401);
    expect(link).not.toHaveBeenCalled();
  });

  it('links, answers, and only then asks to be restarted', async () => {
    const link = vi.fn(async () => ({ link: storedLink(), warnings: [], licenceActivated: true }));
    const { app, onLinked, activateLicence } = await makeApp({}, link);

    const res = await app.inject({
      method: 'POST',
      url: '/api/cloud-link',
      headers: admin,
      payload: { code: 'K7QM4XP2RA' },
    });

    expect(res.statusCode).toBe(201);
    expect(res.json()).toMatchObject({
      linked: true,
      deviceId: DEVICE,
      restarting: true,
      licenceActivated: true,
    });
    // Defaults to the configured cloud address when the page sends none.
    expect(link).toHaveBeenCalledWith(
      expect.objectContaining({
        cloudApiUrl: 'http://cloud-api:3000',
        code: 'K7QM4XP2RA',
        // The licence is activated with the code the redeem returns, inside the same attempt.
        activateLicence,
      })
    );
    await vi.waitFor(() => expect(onLinked).toHaveBeenCalledTimes(1), { timeout: 2000 });
  });

  it('lets a gateway paired by hand (env) be linked through the page', async () => {
    const link = vi.fn(async () => ({ link: storedLink(), warnings: [] }));
    const { app } = await makeApp({ DEVICE_ID: 'env-device', DEVICE_CREDENTIAL: 'x' } as any, link);
    const status = await app.inject({ method: 'GET', url: '/api/cloud-link', headers: admin });
    expect(status.json()).toMatchObject({ linked: true, source: 'env', canLink: true });

    const res = await app.inject({
      method: 'POST',
      url: '/api/cloud-link',
      headers: admin,
      payload: { code: 'X', locationName: 'Demo Restoran' },
    });
    expect(res.statusCode).toBe(201);
    expect(link).toHaveBeenCalledWith(expect.objectContaining({ locationName: 'Demo Restoran' }));
  });

  it('refuses to link again once linked through the page', async () => {
    writeLink();
    const link = vi.fn();
    const { app } = await makeApp({ DEVICE_ID: DEVICE, DEVICE_CREDENTIAL: 'x' } as any, link);
    const status = await app.inject({ method: 'GET', url: '/api/cloud-link', headers: admin });
    expect(status.json()).toMatchObject({ source: 'admin', canLink: false });
    const res = await app.inject({
      method: 'POST',
      url: '/api/cloud-link',
      headers: admin,
      payload: { code: 'X' },
    });
    expect(res.statusCode).toBe(409);
    expect(link).not.toHaveBeenCalled();
  });

  it('passes a cloud refusal through with its message and does not restart', async () => {
    const link = vi.fn(async () => {
      throw new CloudLinkError('Kod je istekao. U Upravljanju lokalom napravite novi.', 400);
    });
    const { app, onLinked } = await makeApp({}, link);
    const res = await app.inject({
      method: 'POST',
      url: '/api/cloud-link',
      headers: admin,
      payload: { code: 'X' },
    });
    expect(res.statusCode).toBe(400);
    expect(res.json().error.message).toMatch(/istekao/);
    await new Promise((r) => setTimeout(r, 700));
    expect(onLinked).not.toHaveBeenCalled();
  });

  it('lets only one link attempt run at a time', async () => {
    let release!: () => void;
    const link = vi.fn(
      () =>
        new Promise<any>((resolve) => {
          release = () => resolve({ link: storedLink(), warnings: [] });
        })
    );
    const { app } = await makeApp({}, link);
    const first = app.inject({
      method: 'POST',
      url: '/api/cloud-link',
      headers: admin,
      payload: { code: 'X' },
    });
    await vi.waitFor(() => expect(link).toHaveBeenCalledTimes(1));
    const second = await app.inject({
      method: 'POST',
      url: '/api/cloud-link',
      headers: admin,
      payload: { code: 'X' },
    });
    expect(second.statusCode).toBe(409);
    release();
    expect((await first).statusCode).toBe(201);
  });

  it('reports a stored link that is not running yet as waiting for a restart', async () => {
    writeLink();
    const { app } = await makeApp();
    const res = await app.inject({ method: 'GET', url: '/api/cloud-link', headers: admin });
    expect(res.json()).toMatchObject({ linked: true, source: 'admin', pendingRestart: true });
  });

  it('reports no hard-lock allow-list warning for the default config', async () => {
    const { app } = await makeApp();
    const res = await app.inject({ method: 'GET', url: '/api/cloud-link', headers: admin });
    expect(res.json().hardLockAllowlistWarning).toBeNull();
  });

  it('names the missing actions, in Serbian, when the allow-list is overridden', async () => {
    const { app } = await makeApp({ ENTITLEMENT_HARD_LOCK_ACTIONS: 'health,login' });
    const res = await app.inject({ method: 'GET', url: '/api/cloud-link', headers: admin });
    const warning = res.json().hardLockAllowlistWarning as string;
    expect(warning).toMatch(/^Lista dozvoljenih akcija pri zaključavanju je pregažena: nedostaju /);
    expect(warning).toContain('close_order');
    expect(warning).toContain('refresh_entitlement');
  });
});

describe('GET /api/setup-status', () => {
  const UUID_RE = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i;

  async function makeStatusApp(
    configOverrides: Partial<Config> = {},
    licenceExtra: { clockWrong?: boolean; clockSkewSeconds?: number | null } = {}
  ) {
    const db = new Database(':memory:');
    runMigrations(db);
    const logger = { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} } as any;
    const app = Fastify({ ajv: { customOptions: { ...GATEWAY_AJV_OPTIONS } } });
    const config = {
      dataDir,
      CLOUD_API_URL: 'http://cloud-api:3000',
      ...configOverrides,
    } as unknown as Config;
    registerDeviceAuth(app, new DeviceAuthService(db, logger), logger, {
      adminToken: 'operator-token-123',
      isLinked: () => isLinkedOrHandConfigured(dataDir, db, config),
    });
    const link = vi.fn(async () => ({ link: storedLink(), warnings: [], licenceActivated: true }));
    registerCloudLinkRoutes(app, {
      config,
      logger,
      onLinked: () => {},
      db,
      link,
      licenceStatus: () => ({
        activated: true,
        state: 'VALID',
        activationError: null,
        ...licenceExtra,
      }),
    });
    await app.ready();
    return { app, db, link };
  }

  it('/api/cloud-link carries the clock diagnosis the operator page reads', async () => {
    writeLink(storedLink());
    const wrong = await makeStatusApp({ DEVICE_ID: DEVICE, TENANT_ID: TENANT } as any, {
      clockWrong: true,
      clockSkewSeconds: 600,
    });
    const res = await wrong.app.inject({
      method: 'GET',
      url: '/api/cloud-link',
      headers: { 'x-gateway-admin-token': 'operator-token-123' },
    });
    expect(res.json().licence).toMatchObject({ clockWrong: true, clockSkewSeconds: 600 });

    const fine = await makeStatusApp({ DEVICE_ID: DEVICE, TENANT_ID: TENANT } as any);
    const ok = await fine.app.inject({
      method: 'GET',
      url: '/api/cloud-link',
      headers: { 'x-gateway-admin-token': 'operator-token-123' },
    });
    expect(ok.json().licence).toMatchObject({ clockWrong: false, clockSkewSeconds: null });
  });

  it('answers without any credential and exposes no ids', async () => {
    writeLink(storedLink({ restaurantName: 'Kafana Centar', locationName: 'Sala' }));
    const { app } = await makeStatusApp({ DEVICE_ID: DEVICE, TENANT_ID: TENANT } as any);
    const res = await app.inject({ method: 'GET', url: '/api/setup-status' });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({
      linked: true,
      restaurantName: 'Kafana Centar',
      locationName: 'Sala',
      licenceActivated: true,
      state: 'linked',
      fingerprint: null,
      claimCode: null,
      claimExpiresAt: null,
      claimExpiresInMs: null,
    });
    expect(res.body).not.toMatch(UUID_RE);
  });

  it('never decrypts the credential: names come from the metadata read', async () => {
    writeLink(storedLink({ restaurantName: 'Kafana Centar', locationName: 'Sala' }));
    const unprotect = vi.mocked(dpapi.unprotectSecret);
    unprotect.mockClear();
    unprotect.mockImplementation(() => {
      throw new Error('DPAPI must not run on a public route');
    });
    try {
      const { app } = await makeStatusApp({ DEVICE_ID: DEVICE, TENANT_ID: TENANT } as any);
      const res = await app.inject({ method: 'GET', url: '/api/setup-status' });
      expect(res.json()).toMatchObject({ restaurantName: 'Kafana Centar', locationName: 'Sala' });
      const info = await app.inject({
        method: 'GET',
        url: '/api/cloud-link',
        headers: { 'x-gateway-admin-token': 'operator-token-123' },
      });
      expect(info.json()).toMatchObject({ locationName: 'Sala' });
      expect(info.body).not.toContain('deviceCredential');

      const page = Fastify();
      registerAdminPage(page, {
        isLinked: () => true,
        linkedNames: () => readCloudLinkMeta(dataDir),
      });
      const html = await page.inject({ method: 'GET', url: '/' });
      expect(html.body).toContain('Kafana Centar');
      expect(unprotect).not.toHaveBeenCalled();
    } finally {
      unprotect.mockReset();
      const real = await vi.importActual<typeof import('../core/dpapi.js')>('../core/dpapi.js');
      unprotect.mockImplementation(real.unprotectSecret);
    }
  });

  it('unlinked: nothing is claimed, no names, no licence', async () => {
    const { app } = await makeStatusApp();
    const res = await app.inject({ method: 'GET', url: '/api/setup-status' });
    expect(res.json()).toEqual({
      linked: false,
      restaurantName: null,
      locationName: null,
      licenceActivated: null,
      state: 'unlinked',
      fingerprint: null,
      claimCode: null,
      claimExpiresAt: null,
      claimExpiresInMs: null,
    });
  });

  it('unlinked with a live claim code shows it', async () => {
    const { app, db } = await makeStatusApp();
    const expiresAt = new Date(Date.now() + 600_000).toISOString();
    setLocalConfig(db, 'claim_code', 'ABCD2345');
    setLocalConfig(db, 'claim_expires_at', expiresAt);
    const res = await app.inject({ method: 'GET', url: '/api/setup-status' });
    expect(res.json()).toMatchObject({ claimCode: 'ABCD2345', claimExpiresAt: expiresAt });
    // The page counts down from what is left by the GATEWAY clock, not from the browser's.
    const left = res.json().claimExpiresInMs;
    expect(left).toBeGreaterThan(590_000);
    expect(left).toBeLessThanOrEqual(600_000);
  });

  it('a credential that cannot be opened: not linked, says relink, and shows the claim code', async () => {
    writeLink(storedLink({ restaurantName: 'Kafana Centar', locationName: 'Sala' }));
    const { app, db } = await makeStatusApp();
    recordCredentialCheck(db, true);
    setLocalConfig(db, 'claim_code', 'ABCD2345');
    setLocalConfig(db, 'claim_expires_at', new Date(Date.now() + 600_000).toISOString());
    const res = await app.inject({ method: 'GET', url: '/api/setup-status' });
    expect(res.json()).toMatchObject({
      linked: false,
      state: 'relink',
      restaurantName: null,
      claimCode: 'ABCD2345',
    });
    // And the code typed on this page is accepted without the service token, like a revoked one.
    const typed = await app.inject({
      method: 'POST',
      url: '/api/cloud-link',
      payload: { code: 'K7QM4XP2RA' },
    });
    expect(typed.statusCode).toBe(201);
  });

  it('revoked: unlinked for every purpose, names withheld', async () => {
    writeLink(storedLink({ restaurantName: 'Kafana Centar', locationName: 'Sala' }));
    const { app, db } = await makeStatusApp();
    setLinkState(db, 'revoked');
    const res = await app.inject({ method: 'GET', url: '/api/setup-status' });
    expect(res.json()).toMatchObject({
      linked: false,
      state: 'revoked',
      restaurantName: null,
      locationName: null,
      licenceActivated: null,
    });
  });

  it('shows the fingerprint of its announcement so the owner can match it, never the secret', async () => {
    const { app, db } = await makeStatusApp();
    setLocalConfig(db, 'announce_secret', 'ab'.repeat(32));
    const res = await app.inject({ method: 'GET', url: '/api/setup-status' });
    expect(res.json().fingerprint).toBe('H4B5');
    expect(res.body).not.toContain('ab'.repeat(32));
  });

  it('hands the announcement to the redeem, so the cloud can bind the code to this gateway', async () => {
    const { app, db, link } = await makeStatusApp();
    setLocalConfig(db, 'announce_id', 'a'.repeat(32));
    setLocalConfig(db, 'announce_secret', 'ab'.repeat(32));
    const res = await app.inject({
      method: 'POST',
      url: '/api/cloud-link',
      payload: { code: 'K7QM4XP2RA' },
    });
    expect(res.statusCode).toBe(201);
    expect(link).toHaveBeenCalledWith(
      expect.objectContaining({ announce: { id: 'a'.repeat(32), secret: 'ab'.repeat(32) } })
    );
  });
});

describe('hard lock', () => {
  it('never blocks linking: a locked gateway gets its licence by linking', async () => {
    const lock = new HardLockManager(
      {} as Config,
      {} as any,
      { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} } as any
    );
    vi.spyOn(lock, 'getHardLockState').mockResolvedValue({ isLocked: true } as any);
    const answer = (url: string) => {
      const reply = { code: vi.fn(() => ({ send: vi.fn() })) };
      return lock
        .hardLockMiddleware({ method: 'POST', url, headers: {}, body: {} } as any, reply as any)
        .then(() => reply.code);
    };

    expect(await answer('/api/cloud-link')).not.toHaveBeenCalled();
    // The exemption is that route only, not everything sharing its prefix.
    expect(await answer('/api/cloud-linkage')).toHaveBeenCalledWith(423);
  });
});
