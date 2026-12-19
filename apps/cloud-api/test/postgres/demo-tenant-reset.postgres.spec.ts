import { ConflictException, NotFoundException } from '@nestjs/common';
import { eq } from 'drizzle-orm';
import * as schema from '../../src/database/schema';
import { DEMO_TABLE_POLICY } from '../../src/modules/demo-tenant/demo-table-policy';
import {
  hashDemoSecrets,
  writeDemoScenario,
} from '../../src/modules/demo-tenant/demo-scenario.writer';
import { buildDemoScenario } from '../../src/modules/demo-tenant/scenario/build-demo-scenario';
import {
  DemoTenantService,
  type DemoCredentials,
} from '../../src/modules/demo-tenant/demo-tenant.service';
import { PasswordHasherService } from '../../src/common/security/password-hasher.service';
import { ALL_MODULES } from '@pos/module-registry';
import { LicenceStateService } from '../../src/modules/licence/licence-state.service';
import { closePostgresTestDb, getPostgresTestDb } from './db';
import { countTenantRows, createTenantShell, fillEveryTenantTable } from './demo-fixtures';

/**
 * DemoTenantService on top of the purger: the purger-level isolation proof lives in
 * demo-purger-isolation.postgres.spec.ts; this file proves what the service adds —
 * the 409/404 mapping, regeneration of reset tables, preservation of identity
 * tables, idempotency and rollback of the whole reset transaction. The "every
 * table has rows" precondition is asserted, not assumed.
 */
describe('DemoTenantService reset/delete (Postgres)', () => {
  let db: Awaited<ReturnType<typeof getPostgresTestDb>>;
  let service: DemoTenantService;

  const nonGlobal = Object.entries(DEMO_TABLE_POLICY)
    .filter(([, p]) => p.kind !== 'global')
    .map(([t]) => t);
  const resetTables = Object.entries(DEMO_TABLE_POLICY)
    .filter(([, p]) => p.kind === 'reset')
    .map(([t]) => t);
  const preserveTables = Object.entries(DEMO_TABLE_POLICY)
    .filter(([, p]) => p.kind === 'preserve')
    .map(([t]) => t);

  async function populated(label: string, isDemo: boolean) {
    const shell = await createTenantShell(db, label, isDemo);
    const scenario = buildDemoScenario(new Date(), 11);
    const secrets = await hashDemoSecrets(scenario);
    await db.transaction((tx) => writeDemoScenario(tx as any, { ...shell, scenario, secrets }));
    await fillEveryTenantTable(db, shell.tenantId, shell.locationId);
    const counts = await countTenantRows(db, shell.tenantId);
    // Precondition: a table with zero rows cannot prove isolation.
    const empty = nonGlobal.filter((t) => counts[t] === 0);
    expect({ label, empty }).toEqual({ label, empty: [] });
    return { ...shell, counts };
  }

  beforeAll(async () => {
    db = await getPostgresTestDb();
    service = new DemoTenantService(db as any);
  });
  afterAll(async () => {
    await closePostgresTestDb();
  });

  it('leaves every tenant-owned table of the real tenant unchanged (reset and delete)', async () => {
    const real = await populated('real', false);
    const demo = await populated('demo', true);

    await service.reset(demo.tenantId);
    expect(await countTenantRows(db, real.tenantId)).toEqual(real.counts);

    await service.remove(demo.tenantId);
    expect(await countTenantRows(db, real.tenantId)).toEqual(real.counts);
    const [gone] = await db
      .select()
      .from(schema.tenants)
      .where(eq(schema.tenants.id, demo.tenantId));
    expect(gone).toBeUndefined();
  });

  it('regenerates reset tables to a fresh scenario and preserves identity tables', async () => {
    const demo = await populated('fresh', true);
    const fresh = await createTenantShell(db, 'reference', true);
    const scenario = buildDemoScenario(new Date(), 11);
    const { counts: expected } = await db.transaction(async (tx) =>
      writeDemoScenario(tx as any, {
        ...fresh,
        scenario,
        secrets: await hashDemoSecrets(scenario),
      })
    );

    // Same seed as the reference: item/modifier counts depend on the seed.
    await service.reset(demo.tenantId, { rngSeed: 11 });
    const after = await countTenantRows(db, demo.tenantId);
    for (const t of resetTables) expect({ t, n: after[t] }).toEqual({ t, n: expected[t] ?? 0 });
    for (const t of preserveTables) expect({ t, n: after[t] }).toEqual({ t, n: demo.counts[t] });
  });

  it('reset drops webhook endpoints and delivery-platform configs of that demo only', async () => {
    const demo = await populated('integ-demo', true);
    const otherDemo = await populated('integ-other-demo', true);
    const real = await populated('integ-real', false);
    const integrationRows = async (tenantId: string) => ({
      webhooks: (
        await db
          .select()
          .from(schema.notificationWebhookEndpoints)
          .where(eq(schema.notificationWebhookEndpoints.tenantId, tenantId))
      ).length,
      platforms: (
        await db
          .select()
          .from(schema.deliveryPlatformConfigs)
          .where(eq(schema.deliveryPlatformConfigs.tenantId, tenantId))
      ).length,
    });
    // Precondition (not assumed): all three tenants start with both kinds of config.
    for (const t of [demo, otherDemo, real]) {
      expect(await integrationRows(t.tenantId)).toEqual({ webhooks: 1, platforms: 1 });
    }

    await service.reset(demo.tenantId);

    expect(await integrationRows(demo.tenantId)).toEqual({ webhooks: 0, platforms: 0 });
    expect(await integrationRows(otherDemo.tenantId)).toEqual({ webhooks: 1, platforms: 1 });
    expect(await integrationRows(real.tenantId)).toEqual({ webhooks: 1, platforms: 1 });
  });

  it('renews the demo licence on reset so the demo is never left locked', async () => {
    const demo = await populated('licence', true);
    // The fixture row has status NULL (never checked), which LicenceGuard treats as locked.
    const licences = new LicenceStateService(db as any);
    expect((await licences.getForTenant(demo.tenantId)).state).toBe('NONE');
    await service.reset(demo.tenantId);
    const after = await licences.getForTenant(demo.tenantId);
    expect(after.state).toBe('VALID');
    expect([...after.modules].sort()).toEqual(Object.keys(ALL_MODULES).sort());
  });

  it('preserves devices, pairing codes, location and licence row', async () => {
    const demo = await populated('device', true);
    const [deviceBefore] = await db
      .select()
      .from(schema.devices)
      .where(eq(schema.devices.tenantId, demo.tenantId));
    await service.reset(demo.tenantId);
    const [deviceAfter] = await db
      .select()
      .from(schema.devices)
      .where(eq(schema.devices.tenantId, demo.tenantId));
    expect(deviceAfter).toEqual(deviceBefore);
    const [loc] = await db
      .select()
      .from(schema.locations)
      .where(eq(schema.locations.id, demo.locationId));
    expect(loc).toBeDefined();
    const [tenant] = await db
      .select()
      .from(schema.tenants)
      .where(eq(schema.tenants.id, demo.tenantId));
    expect(tenant.demoSeededAt).not.toBeNull();
    expect(tenant.demoSeedVersion).toBe(1);
  });

  it('is idempotent: two resets give the same counts', async () => {
    const demo = await populated('twice', true);
    await service.reset(demo.tenantId, { rngSeed: 5 });
    const once = await countTenantRows(db, demo.tenantId);
    await service.reset(demo.tenantId, { rngSeed: 5 });
    expect(await countTenantRows(db, demo.tenantId)).toEqual(once);
  });

  it('refuses to reset a real tenant with 409 and changes nothing', async () => {
    const real = await populated('guard-reset', false);
    await expect(service.reset(real.tenantId)).rejects.toThrow(ConflictException);
    await expect(service.reset(real.tenantId)).rejects.toThrow(
      'Samo demo restoran može da se resetuje'
    );
    expect(await countTenantRows(db, real.tenantId)).toEqual(real.counts);
  });

  it('refuses to delete a real tenant with 409 and changes nothing', async () => {
    const real = await populated('guard-delete', false);
    await expect(service.remove(real.tenantId)).rejects.toThrow(ConflictException);
    await expect(service.remove(real.tenantId)).rejects.toThrow(
      'Samo demo restoran može da se obriše'
    );
    expect(await countTenantRows(db, real.tenantId)).toEqual(real.counts);
  });

  it('rolls back when the scenario writer throws', async () => {
    const demo = await populated('rollback', true);
    const failing = jest.fn().mockRejectedValue(new Error('generator exploded'));
    await expect(service.reset(demo.tenantId, { writer: failing })).rejects.toThrow(
      'generator exploded'
    );
    expect(await countTenantRows(db, demo.tenantId)).toEqual(demo.counts);
  });

  it('returns 404 for an unknown tenant id (reset and delete)', async () => {
    const unknown = '00000000-0000-4000-8000-00000000dead';
    await expect(service.reset(unknown)).rejects.toThrow(NotFoundException);
    await expect(service.reset(unknown)).rejects.toThrow('Restoran nije pronađen');
    await expect(service.remove(unknown)).rejects.toThrow(NotFoundException);
  });

  describe('create', () => {
    it('creates a seeded demo tenant with a valid licence for every module', async () => {
      const creds = await service.create({ name: 'Proba Demo' });
      const [tenant] = await db
        .select()
        .from(schema.tenants)
        .where(eq(schema.tenants.id, creds.tenantId));
      expect(tenant).toMatchObject({ isDemo: true, name: 'Proba Demo', demoSeedVersion: 1 });
      // What LicenceGuard reads: without this the demo's first login would get 402.
      const licence = await new LicenceStateService(db as any).getForTenant(creds.tenantId);
      expect(licence.state).toBe('VALID');
      expect([...licence.modules].sort()).toEqual(Object.keys(ALL_MODULES).sort());
      const counts = await countTenantRows(db, creds.tenantId);
      expect(counts.orders).toBeGreaterThan(0);
      expect(creds.employees.length).toBeGreaterThan(0);
    });
  });

  describe('credentials', () => {
    const hasher = new PasswordHasherService();
    async function stored(tenantId: string) {
      return db
        .select({
          code: schema.employees.employeeCode,
          pinHash: schema.employees.pinHash,
          passwordHash: schema.employees.passwordHash,
          email: schema.employees.email,
        })
        .from(schema.employees)
        .where(eq(schema.employees.tenantId, tenantId));
    }
    async function assertLoginWorks(creds: DemoCredentials) {
      const rows = await stored(creds.tenantId);
      const owner = rows.find((r) => r.email === creds.ownerEmail)!;
      expect(await hasher.verify(creds.password, owner.passwordHash!)).toBe(true);
      for (const e of creds.employees) {
        const row = rows.find((r) => r.code === e.code)!;
        expect({ code: e.code, ok: await hasher.verify(e.pin, row.pinHash!) }).toEqual({
          code: e.code,
          ok: true,
        });
      }
    }

    it('gives each demo tenant its own random password and PINs, rotated on reset', async () => {
      const a = await service.create({ name: 'Kred A' });
      const b = await service.create({ name: 'Kred B' });
      expect(a.password).not.toBe(b.password);
      expect(a.employees.map((e) => e.pin)).not.toEqual(b.employees.map((e) => e.pin));
      for (const c of [a, b]) {
        expect(c.password).not.toBe('Demo!1234');
        for (const e of c.employees) expect(e.pin).toMatch(/^\d{4}$/);
        expect(new Set(c.employees.map((e) => e.pin)).size).toBe(c.employees.length);
      }
      await assertLoginWorks(a);

      const after = await service.reset(a.tenantId);
      expect(after.password).not.toBe(a.password);
      expect(after.employees.map((e) => e.pin)).not.toEqual(a.employees.map((e) => e.pin));
      await assertLoginWorks(after);
      const owner = (await stored(a.tenantId)).find((r) => r.email === a.ownerEmail)!;
      expect(await hasher.verify(a.password, owner.passwordHash!)).toBe(false);
    });
  });

  it('lists a demo tenant with two locations once', async () => {
    const demo = await populated('two-loc', true);
    const [le] = await db
      .select()
      .from(schema.legalEntities)
      .where(eq(schema.legalEntities.tenantId, demo.tenantId));
    await db.insert(schema.locations).values({
      tenantId: demo.tenantId,
      legalEntityId: le.id,
      name: 'Druga',
      code: `L2-${demo.tenantId.slice(0, 8)}`,
    });
    const views = (await service.list()).filter((t) => t.id === demo.tenantId);
    expect(views).toHaveLength(1);
    expect(views[0].locationId).toBe(demo.locationId);
  });

  it('lists demo tenants only', async () => {
    const real = await populated('list-real', false);
    const demo = await populated('list-demo', true);
    const ids = (await service.list()).map((t) => t.id);
    expect(ids).toContain(demo.tenantId);
    expect(ids).not.toContain(real.tenantId);
  });
});
