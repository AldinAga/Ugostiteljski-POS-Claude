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
 * After a real fiscal receipt, a location cannot leave 'required' except by its owner: otherwise a
 * manager could switch the profile to "not a taxpayer" and close real sales as non-fiscal. Through
 * the real route and a real SQLite schema; the owner is the holder of fiscal.training.manage.
 */

const TENANT = 'tenant-down';
const LOCATION = 'loc-down';

describe('leaving "required" after a real fiscal receipt is the owner only', () => {
  let db: Database.Database;
  let app: FastifyInstance;
  let keys: TestKeyPair;
  let device: Record<string, string>;

  const manager = () => as('mgr-1', ['settings.manage']);
  const owner = () => as('own-1', ['settings.manage', 'fiscal.training.manage']);
  const as = (employeeId: string, permissions: string[]) => ({
    ...device,
    'x-employee-assertion': makeAssertion(keys, {
      tenant_id: TENANT,
      employee_id: employeeId,
      permissions,
    }),
  });
  const write = (headers: Record<string, string>, payload: Record<string, unknown> = {}) =>
    app.inject({
      method: 'POST',
      url: '/fiscal/profiles',
      headers,
      payload: { id: 'profile-1', provider: 'mock', ...payload },
    });
  const mode = () =>
    (
      db
        .prepare('SELECT fiscal_compliance_mode AS m FROM fiscal_profiles WHERE id = ?')
        .get('profile-1') as { m: string }
    ).m;
  const changes = () => db.prepare('SELECT * FROM fiscal_profile_changes ORDER BY rowid').all();
  const realReceiptIssued = (location = LOCATION) =>
    db
      .prepare(
        `INSERT INTO fiscal_training_state (tenant_id, location_id, enabled, closed_at)
         VALUES (?, ?, 0, datetime('now'))`
      )
      .run(TENANT, location);

  beforeEach(async () => {
    db = new Database(':memory:');
    db.pragma('foreign_keys = ON');
    runMigrations(db);
    const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } as any;
    keys = makeKeyPair();
    const credential = generateDeviceCredential();
    db.prepare(
      `INSERT INTO device (id, site_id, name, credential_hash, tenant_id, location_id, status)
       VALUES ('dev-1', 'site-down', 'dev-1', ?, ?, ?, 'active')`
    ).run(sha256Hex(credential), TENANT, LOCATION);
    device = { 'x-device-id': 'dev-1', 'x-device-credential': credential };
    app = Fastify();
    registerDeviceAuth(app, new DeviceAuthService(db, logger), logger);
    registerFiscalRoutes(
      app,
      new FiscalizationService(db, logger),
      logger,
      new EmployeeAssertionVerifier({
        publicKey: keys.publicKey,
        now: () => new Date(),
        logger,
        observeIssuedAt: () => {},
      }),
      { receiptMode: new ReceiptModeService(db) }
    );
    await app.ready();
    // A location that starts out an obligor, as the cloud configures it.
    expect((await write(owner(), { fiscalComplianceMode: 'required' })).statusCode).toBe(201);
  });
  afterEach(async () => {
    await app.close();
    db.close();
  });

  it('before any real receipt a manager may still switch the location to optional', async () => {
    expect((await write(manager(), { fiscalComplianceMode: 'optional' })).statusCode).toBe(201);
    expect(mode()).toBe('optional');
  });

  it('after a real receipt a manager is refused, the profile stays required and nothing is recorded', async () => {
    realReceiptIssued();
    const before = changes().length;
    const res = await write(manager(), { fiscalComplianceMode: 'optional' });
    expect(res.statusCode).toBe(403);
    expect(res.json().code).toBe('REAL_RECEIPT_ISSUED');
    expect(mode()).toBe('required');
    expect(changes()).toHaveLength(before);
  });

  it('after a real receipt the owner may do it, and the change is recorded under the owner', async () => {
    realReceiptIssued();
    const res = await write(owner(), { fiscalComplianceMode: 'disabled' });
    expect(res.statusCode).toBe(201);
    expect(mode()).toBe('disabled');
    const last = changes().at(-1) as Record<string, any>;
    expect(last).toMatchObject({ employee_id: 'own-1', source: 'till' });
    expect(JSON.parse(last.before_json).fiscalComplianceMode).toBe('required');
    expect(JSON.parse(last.after_json).fiscalComplianceMode).toBe('disabled');
  });

  it('after a real receipt a manager may still change other fields while the mode stays required', async () => {
    realReceiptIssued();
    const res = await write(manager(), {
      fiscalComplianceMode: 'required',
      stornoApprovalThresholdMinor: 5000,
    });
    expect(res.statusCode).toBe(201);
    expect(mode()).toBe('required');
  });

  it('a profile that is already optional is not a downgrade: a manager may edit it after a real receipt', async () => {
    await write(owner(), { fiscalComplianceMode: 'optional' });
    realReceiptIssued();
    const res = await write(manager(), {
      fiscalComplianceMode: 'optional',
      businessName: 'Lokal d.o.o.',
    });
    expect(res.statusCode).toBe(201);
  });

  const profileRows = (id: string) =>
    db.prepare('SELECT * FROM fiscal_profiles WHERE id = ?').all(id) as Array<Record<string, any>>;

  it('a new optional profile B next to a deactivated required A is the same downgrade and is refused', async () => {
    await write(owner(), { fiscalComplianceMode: 'required', active: false });
    realReceiptIssued();
    const res = await write(manager(), { id: 'profile-2', fiscalComplianceMode: 'optional' });
    expect(res.statusCode).toBe(403);
    expect(res.json().code).toBe('REAL_RECEIPT_ISSUED');
    expect(profileRows('profile-2')).toHaveLength(0);
  });

  it('deactivating the required profile A while a newer active optional B exists is refused and rolled back', async () => {
    // B exists beside A and is newer, so A (first active) still decides: not a downgrade yet.
    await write(owner(), { id: 'profile-2', fiscalComplianceMode: 'optional' });
    db.prepare(
      `UPDATE fiscal_profiles SET created_at = datetime('now', '+1 hour') WHERE id = ?`
    ).run('profile-2');
    realReceiptIssued();
    const before = changes().length;
    const res = await write(manager(), { fiscalComplianceMode: 'required', active: false });
    expect(res.statusCode).toBe(403);
    expect(profileRows('profile-1')[0]!.active).toBe(1);
    expect(changes()).toHaveLength(before);
  });

  it('the owner may do either, and the change is recorded', async () => {
    await write(owner(), { fiscalComplianceMode: 'required', active: false });
    realReceiptIssued();
    expect(
      (await write(owner(), { id: 'profile-2', fiscalComplianceMode: 'optional' })).statusCode
    ).toBe(201);
    expect(profileRows('profile-2')).toHaveLength(1);
  });

  it('a real receipt still waiting for the PFR locks it too, before any receipt has been issued', async () => {
    db.prepare(
      `INSERT INTO fiscal_documents (id, tenant_id, location_id, order_id, invoice_type, transaction_type,
         total_amount_minor, status, receipt_kind)
       VALUES ('d-wait', ?, ?, 'o-wait', 'Normal', 'Sale', 100, 'pending', 'fiscal')`
    ).run(TENANT, LOCATION);
    const res = await write(manager(), { fiscalComplianceMode: 'optional' });
    expect(res.statusCode).toBe(403);
    expect(mode()).toBe('required');
  });

  describe('GET /fiscal/profiles reports the mode the receipt choice uses', () => {
    const read = async () =>
      (await app.inject({ method: 'GET', url: '/fiscal/profiles', headers: device })).json();
    const receiptMode = () =>
      new ReceiptModeService(db).complianceMode({ tenantId: TENANT, locationId: LOCATION });

    it('only an inactive optional profile exists: required, like the default for no profile', async () => {
      await write(owner(), { fiscalComplianceMode: 'optional', active: false });
      expect((await read()).effectiveComplianceMode).toBe('required');
      expect((await read()).stornoApprovalThresholdMinor).toBe(0);
    });

    it('an older inactive optional profile does not hide the active required one', async () => {
      await write(owner(), { id: 'old', fiscalComplianceMode: 'optional', active: false });
      db.prepare(
        `UPDATE fiscal_profiles SET created_at = datetime('now', '-1 day') WHERE id = 'old'`
      ).run();
      expect((await read()).effectiveComplianceMode).toBe('required');
    });

    it('with several active profiles the oldest decides, the same as the receipt choice', async () => {
      await write(owner(), { id: 'newer', fiscalComplianceMode: 'optional' });
      db.prepare(
        `UPDATE fiscal_profiles SET created_at = datetime('now', '+1 hour') WHERE id = 'newer'`
      ).run();
      expect((await read()).effectiveComplianceMode).toBe('required');
      expect((await read()).effectiveComplianceMode).toBe(receiptMode());
    });
  });

  it("another location's real receipt does not lock this one", async () => {
    realReceiptIssued('loc-elsewhere');
    expect((await write(manager(), { fiscalComplianceMode: 'optional' })).statusCode).toBe(201);
  });
});
