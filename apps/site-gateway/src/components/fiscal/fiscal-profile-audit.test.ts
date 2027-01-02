import Database from 'better-sqlite3';
import Fastify, { type FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { runMigrations } from '../../database/migrate.js';
import {
  DeviceAuthService,
  generateDeviceCredential,
  registerDeviceAuth,
  sha256Hex,
} from '../../core/device-auth.js';
import { EmployeeAssertionVerifier } from '../../core/employee-assertion.js';
import {
  makeAssertion,
  makeKeyPair,
  type TestKeyPair,
} from '../../test-support/employee-assertion.js';
import { registerFiscalRoutes } from './fiscal-routes.js';
import { FiscalizationService } from './fiscalization.service.js';
import { ReceiptModeService } from './receipt-mode.service.js';

/**
 * Who changed a location's fiscal profile, and when: a durable record (fiscal_profile_changes), not
 * a log line. Through the real route with a real SQLite schema. Two writers exist: a manager at the
 * till (a signed assertion with settings.manage) and the owner's storno threshold pulled from the
 * cloud. Both leave a row; a refused write leaves none; a change without its record cannot happen.
 */

const TENANT = 'tenant-audit';
const LOCATION = 'loc-audit';

describe('fiscal profile changes are recorded', () => {
  let db: Database.Database;
  let app: FastifyInstance;
  let service: FiscalizationService;
  let keys: TestKeyPair;
  let device: Record<string, string>;

  const as = (employeeId: string, permissions: string[], tenant = TENANT) => ({
    ...device,
    'x-employee-assertion': makeAssertion(keys, {
      tenant_id: tenant,
      employee_id: employeeId,
      permissions,
    }),
  });
  const write = (headers: Record<string, string>, payload: Record<string, unknown> = {}) =>
    app.inject({
      method: 'POST',
      url: '/fiscal/profiles',
      headers,
      payload: {
        id: 'profile-1',
        provider: 'mock',
        stornoApprovalThresholdMinor: 1000,
        ...payload,
      },
    });
  const changes = () =>
    db.prepare('SELECT * FROM fiscal_profile_changes ORDER BY rowid').all() as Array<
      Record<string, any>
    >;
  const list = (headers = device, query = '') =>
    app.inject({ method: 'GET', url: `/fiscal/profiles${query}`, headers });
  const patchThreshold = (
    headers: Record<string, string>,
    profile: { id: string; updated_at: string }
  ) =>
    app.inject({
      method: 'PATCH',
      url: '/fiscal/profiles',
      headers,
      payload: {
        id: profile.id,
        expectedUpdatedAt: profile.updated_at,
        stornoApprovalThresholdMinor: 900,
      },
    });

  beforeEach(async () => {
    db = new Database(':memory:');
    db.pragma('foreign_keys = ON');
    runMigrations(db);
    const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } as any;
    keys = makeKeyPair();
    const credential = generateDeviceCredential();
    db.prepare(
      `INSERT INTO device (id, site_id, name, credential_hash, tenant_id, location_id, status)
       VALUES ('dev-1', 'site-audit', 'dev-1', ?, ?, ?, 'active')`
    ).run(sha256Hex(credential), TENANT, LOCATION);
    device = { 'x-device-id': 'dev-1', 'x-device-credential': credential };
    service = new FiscalizationService(db, logger);
    app = Fastify();
    registerDeviceAuth(app, new DeviceAuthService(db, logger), logger);
    registerFiscalRoutes(
      app,
      service,
      logger,
      new EmployeeAssertionVerifier({
        publicKey: keys.publicKey,
        now: () => new Date(),
        logger,
        observeIssuedAt: () => {},
      })
    );
    await app.ready();
  });
  afterEach(async () => {
    await app.close();
    db.close();
  });

  it.each([TENANT, 'other-tenant'])(
    'returns no profiles to an unlocated device in %s',
    async (tenantId) => {
      await write(as('mgr-1', ['settings.manage']));
      const credential = generateDeviceCredential();
      db.prepare(
        `INSERT INTO device (id, site_id, name, credential_hash, tenant_id, location_id, status)
       VALUES ('dev-no-location', 'site-audit', 'dev-no-location', ?, ?, NULL, 'active')`
      ).run(sha256Hex(credential), tenantId);
      const headers = { 'x-device-id': 'dev-no-location', 'x-device-credential': credential };
      expect(service.listProfiles(TENANT, '')).toEqual([]);
      expect(service.listProfiles()).toEqual([]);
      for (const query of ['', `?locationId=${LOCATION}`]) {
        const res = await list(headers, query);
        expect(res.statusCode).toBe(200);
        expect(res.json()).toMatchObject({
          locationId: null,
          profiles: [],
          effectiveComplianceMode: 'required',
          stornoApprovalThresholdMinor: 0,
        });
      }
    }
  );

  it('reports the payment compliance mode and edits the threshold used for issuance', async () => {
    const manager = as('mgr-1', ['settings.manage']);
    await write(manager, { fiscalComplianceMode: 'optional', stornoApprovalThresholdMinor: 1000 });
    await write(manager, {
      id: 'other-profile',
      fiscalComplianceMode: 'required',
      stornoApprovalThresholdMinor: 2000,
    });
    db.prepare('UPDATE fiscal_profiles SET created_at = ? WHERE id = ?').run(
      '2000-01-01 00:00:00',
      'other-profile'
    );

    const issuer = service.getActiveProfile(TENANT, LOCATION)!;
    const res = await list();
    const first = res.json().profiles[0];
    expect(first.id).not.toBe(issuer.id);
    expect(
      new ReceiptModeService(db).complianceMode({ tenantId: TENANT, locationId: LOCATION })
    ).toBe('required');
    expect(res.json()).toMatchObject({
      effectiveProfileId: issuer.id,
      effectiveComplianceMode: 'required',
      stornoApprovalThresholdMinor: issuer.storno_approval_threshold_minor,
    });
    expect((await patchThreshold(manager, first)).statusCode).toBe(409);
    expect((await patchThreshold(manager, issuer)).statusCode).toBe(200);
    expect(service.getActiveProfile(TENANT, LOCATION)?.storno_approval_threshold_minor).toBe(900);
    expect(service.listProfiles(TENANT, LOCATION)[0]?.storno_approval_threshold_minor).toBe(2000);
  });

  it('reports the paired location before its first fiscal profile exists', async () => {
    const res = await list();
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ locationId: LOCATION, profiles: [] });
  });

  it('changes only the threshold and revision of an inactive profile', async () => {
    const manager = as('mgr-1', ['settings.manage']);
    await write(manager, { active: false, fiscalComplianceMode: 'optional' });
    db.prepare("UPDATE fiscal_profiles SET business_name = ' Legacy name ' WHERE id = ?").run(
      'profile-1'
    );
    const [before] = service.listProfiles(TENANT, LOCATION);
    expect((await patchThreshold(device, before)).statusCode).toBe(403);
    expect((await patchThreshold(manager, before)).statusCode).toBe(200);
    const [after] = service.listProfiles(TENANT, LOCATION);
    expect(after.updated_at).not.toBe(before.updated_at);
    expect(after).toEqual({
      ...before,
      updated_at: after.updated_at,
      storno_approval_threshold_minor: 900,
    });
    expect((await patchThreshold(manager, before)).statusCode).toBe(409);
    expect(changes()).toHaveLength(2);
    expect(service.getActiveProfile(TENANT, LOCATION)).toBeNull();
    expect((await list()).json()).toMatchObject({
      effectiveProfileId: null,
      effectiveComplianceMode: 'required',
      stornoApprovalThresholdMinor: 0,
    });
  });

  it('a manager creating a profile leaves one record: who, from which till, nothing before, what it is now', async () => {
    expect((await write(as('mgr-1', ['settings.manage']))).statusCode).toBe(201);
    const rows = changes();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      profile_id: 'profile-1',
      tenant_id: TENANT,
      location_id: LOCATION,
      source: 'till',
      employee_id: 'mgr-1',
      device_id: 'dev-1',
      before_json: null,
    });
    expect(rows[0]!.created_at).toBeTruthy();
    expect(JSON.parse(rows[0]!.after_json)).toMatchObject({
      provider: 'mock',
      stornoApprovalThresholdMinor: 1000,
    });
  });

  it('raising the storno threshold records the old and the new value under the manager who did it', async () => {
    await write(as('mgr-1', ['settings.manage']));
    await write(as('mgr-2', ['settings.manage']), { stornoApprovalThresholdMinor: 250000 });
    const rows = changes();
    expect(rows).toHaveLength(2);
    expect(rows[1]).toMatchObject({ employee_id: 'mgr-2', source: 'till' });
    expect(JSON.parse(rows[1]!.before_json).stornoApprovalThresholdMinor).toBe(1000);
    expect(JSON.parse(rows[1]!.after_json).stornoApprovalThresholdMinor).toBe(250000);
  });

  it('keeps omitted legacy device fields in SQLite when a till switches to mock', async () => {
    const manager = as('mgr-1', ['settings.manage']);
    const legacy = {
      base_url: 'http://old-user:old-pass@old-device',
      api_key_ref: 'legacy_ref',
      business_name: 'X'.repeat(201),
      tin: '1'.repeat(33),
    };
    await write(manager);
    db.prepare(
      `UPDATE fiscal_profiles SET provider = 'http', base_url = ?, api_key_ref = ?, business_name = ?, tin = ?
       WHERE id = 'profile-1'`
    ).run(legacy.base_url, legacy.api_key_ref, legacy.business_name, legacy.tin);

    const res = await write(manager);
    expect(res.statusCode).toBe(201);
    expect(service.listProfiles(TENANT, LOCATION)[0]).toMatchObject({
      provider: 'mock',
      ...legacy,
    });
    expect(changes()[1]!.before_json).not.toContain(legacy.base_url);
    expect(changes()[1]!.after_json).not.toContain(legacy.api_key_ref);
  });

  it('rejects a stale till save after another till corrects the compliance mode', async () => {
    const first = as('mgr-1', ['settings.manage']);
    const second = as('mgr-2', ['settings.manage']);
    expect((await write(first, { fiscalComplianceMode: 'optional' })).statusCode).toBe(201);
    // A timestamp ahead of the wall clock makes it deterministic that the write must advance it.
    const revision = '2099-01-01 00:00:00.000';
    db.prepare('UPDATE fiscal_profiles SET updated_at = ? WHERE id = ?').run(revision, 'profile-1');
    const fixed = await write(second, {
      expectedUpdatedAt: revision,
      fiscalComplianceMode: 'required',
      provider: 'http',
      baseUrl: 'http://pfr.lan',
      apiKeyRef: 'FISCAL_PROFILE_1_API_KEY',
    });
    expect(fixed.statusCode).toBe(201);
    expect(fixed.json().profile.updated_at).not.toBe(revision);

    const stale = await write(first, {
      expectedUpdatedAt: revision,
      fiscalComplianceMode: 'optional',
      stornoApprovalThresholdMinor: 500000,
    });
    expect(stale.statusCode).toBe(409);
    expect(stale.json().code).toBe('FISCAL_PROFILE_CHANGED');
    expect(service.listProfiles(TENANT, LOCATION)[0]).toMatchObject({
      provider: 'http',
      fiscal_compliance_mode: 'required',
      storno_approval_threshold_minor: 1000,
    });
    expect(changes()).toHaveLength(2);
  });

  it('rejects a second versioned creation when a profile already exists for the location', async () => {
    const manager = as('mgr-1', ['settings.manage']);
    expect((await write(manager, { expectedUpdatedAt: null })).statusCode).toBe(201);
    const stale = await write(manager, { id: 'other-id', expectedUpdatedAt: null });
    expect(stale.statusCode).toBe(409);
    expect(stale.json().code).toBe('FISCAL_PROFILE_CHANGED');
    expect(service.listProfiles(TENANT, LOCATION)).toHaveLength(1);
    expect(changes()).toHaveLength(1);
  });

  it('records only the NAME of the key variable, never a key, and no business data', async () => {
    await write(as('mgr-1', ['settings.manage']), {
      provider: 'http',
      baseUrl: 'http://pfr.invalid:8080',
      apiKeyRef: 'FISCAL_PROFILE_1_API_KEY',
      tin: '123456789',
      businessName: 'Restoran',
    });
    const row = changes()[0]!;
    const after = JSON.parse(row.after_json);
    expect(after).toMatchObject({ provider: 'http', apiKeyRef: 'FISCAL_PROFILE_1_API_KEY' });
    expect(row.after_json).not.toContain('123456789');
    expect(row.after_json).not.toContain('Restoran');
  });

  it('a cashier without settings.manage changes nothing and leaves no record', async () => {
    await write(as('mgr-1', ['settings.manage']));
    const res = await write(as('c-1', ['pos.payments.refund']), {
      stornoApprovalThresholdMinor: 0,
    });
    expect(res.statusCode).toBe(403);
    expect(changes()).toHaveLength(1);
  });

  it("another tenant's profile id is refused (409) and leaves no record in either tenant", async () => {
    await write(as('mgr-1', ['settings.manage']));
    const credential = generateDeviceCredential();
    db.prepare(
      `INSERT INTO device (id, site_id, name, credential_hash, tenant_id, location_id, status)
       VALUES ('dev-b', 'site-b', 'dev-b', ?, 'tenant-b', 'loc-b', 'active')`
    ).run(sha256Hex(credential));
    const attacker = {
      'x-device-id': 'dev-b',
      'x-device-credential': credential,
      'x-employee-assertion': makeAssertion(keys, {
        tenant_id: 'tenant-b',
        employee_id: 'mgr-b',
        permissions: ['settings.manage'],
      }),
    };
    expect((await write(attacker, { provider: 'mock' })).statusCode).toBe(409);
    expect(changes()).toHaveLength(1);
  });

  it('is atomic: when the record cannot be written the profile is not changed', async () => {
    await write(as('mgr-1', ['settings.manage']));
    db.exec('DROP TABLE fiscal_profile_changes');
    const res = await write(as('mgr-1', ['settings.manage']), { stornoApprovalThresholdMinor: 9 });
    expect(res.statusCode).toBeGreaterThanOrEqual(500);
    const row = db
      .prepare('SELECT storno_approval_threshold_minor AS t FROM fiscal_profiles WHERE id = ?')
      .get('profile-1') as { t: number };
    expect(row.t).toBe(1000);
  });

  describe('what is typed into apiKeyRef and baseUrl is checked on the way in', () => {
    const manager = () => as('mgr-1', ['settings.manage']);
    const nothingWritten = () => {
      expect(db.prepare('SELECT COUNT(*) AS c FROM fiscal_profiles').get()).toEqual({ c: 0 });
      expect(changes()).toEqual([]);
    };

    it.each([
      ['a lower-case key', 'not_a_real_key_lower_case_123'],
      ['a key with dashes, dots and =', 'ab-12.cd34EF=='],
      ['a name with a space', 'FISCAL PFR KEY'],
      ['an empty string', ''],
      ['a name starting with a digit', '1FISCAL_KEY'],
      ['a name over 128 characters', `A${'B'.repeat(128)}`],
    ])('refuses apiKeyRef that is %s, writes nothing and does not echo it', async (_n, value) => {
      const res = await write(manager(), {
        provider: 'http',
        baseUrl: 'http://pfr.lan',
        apiKeyRef: value,
      });
      expect(res.statusCode).toBe(400);
      expect(res.json().code).toBe('API_KEY_REF_INVALID');
      if (value.length > 3) expect(res.body).not.toContain(value);
      nothingWritten();
    });

    it.each([
      ['a password in the address', 'http://user:secret99@pfr.lan:8080'],
      ['a user in the address', 'http://admin@pfr.lan'],
      ['a scheme that is not http', 'ftp://pfr.lan'],
      ['no scheme', 'pfr.lan:8080'],
      ['a script', 'javascript:alert(1)'],
      ['no host', 'http://'],
      ['a space', 'http://pfr.lan/ x'],
    ])('refuses baseUrl with %s, writes nothing and does not echo it', async (_n, value) => {
      const res = await write(manager(), {
        provider: 'http',
        baseUrl: value,
        apiKeyRef: 'FISCAL_PFR_API_KEY',
      });
      expect(res.statusCode).toBe(400);
      expect(res.json().code).toBe('BASE_URL_INVALID');
      expect(res.body).not.toContain('secret99');
      nothingWritten();
    });

    it('keeps both as typed: a good name and a plain address are stored and recorded unchanged', async () => {
      const baseUrl = 'HTTP://PFR.Example:8080/Api/';
      const res = await write(manager(), {
        provider: 'http',
        baseUrl,
        apiKeyRef: 'FISCAL_PFR_API_KEY',
      });
      expect(res.statusCode).toBe(201);
      const row = db
        .prepare('SELECT base_url, api_key_ref FROM fiscal_profiles WHERE id = ?')
        .get('profile-1');
      expect(row).toEqual({ base_url: baseUrl, api_key_ref: 'FISCAL_PFR_API_KEY' });
      expect(JSON.parse(changes()[0]!.after_json)).toMatchObject({
        baseUrl,
        apiKeyRef: 'FISCAL_PFR_API_KEY',
      });
    });

    it.each(['http://192.168.1.50:8080', 'https://pfr.example/api'])(
      'accepts the address %s',
      async (baseUrl) => {
        const res = await write(manager(), {
          provider: 'http',
          baseUrl,
          apiKeyRef: 'FISCAL_PFR_API_KEY',
        });
        expect(res.statusCode).toBe(201);
      }
    );

    it('a caller without settings.manage gets 403 first, not a hint about the input', async () => {
      const res = await write(as('c-1', ['pos.payments.refund']), {
        provider: 'http',
        baseUrl: 'http://user:pw@pfr.lan',
        apiKeyRef: 'bad key',
      });
      expect(res.statusCode).toBe(403);
      nothingWritten();
    });
  });

  describe("the owner's threshold pulled from the cloud", () => {
    it('invalidates the till revision when the owner changes the threshold', async () => {
      const manager = as('mgr-1', ['settings.manage']);
      const created = await write(manager);
      const revision = created.json().profile.updated_at;
      service.applyStornoThreshold(LOCATION, 75000, TENANT);

      const stale = await write(manager, { expectedUpdatedAt: revision });
      expect(stale.statusCode).toBe(409);
      expect(stale.json().code).toBe('FISCAL_PROFILE_CHANGED');
      expect(service.listProfiles(TENANT, LOCATION)[0]?.storno_approval_threshold_minor).toBe(
        75000
      );
      expect(changes()).toHaveLength(2);
    });

    it('records one row per profile that actually changed, as cloud with no employee', async () => {
      await write(as('mgr-1', ['settings.manage']));
      service.applyStornoThreshold(LOCATION, 500000, TENANT);
      const rows = changes();
      expect(rows).toHaveLength(2);
      expect(rows[1]).toMatchObject({ source: 'cloud', employee_id: null, device_id: null });
      expect(JSON.parse(rows[1]!.before_json).stornoApprovalThresholdMinor).toBe(1000);
      expect(JSON.parse(rows[1]!.after_json).stornoApprovalThresholdMinor).toBe(500000);
    });

    it('the same value again writes nothing', async () => {
      await write(as('mgr-1', ['settings.manage']));
      service.applyStornoThreshold(LOCATION, 1000, TENANT);
      expect(changes()).toHaveLength(1);
    });

    it('a location with no profile writes nothing', () => {
      expect(service.applyStornoThreshold('loc-none', 5, TENANT).written).toBe(0);
      expect(changes()).toEqual([]);
    });
  });
});
