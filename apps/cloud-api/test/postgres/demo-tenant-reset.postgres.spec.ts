import { ConflictException, NotFoundException } from '@nestjs/common';
import { eq } from 'drizzle-orm';
import * as schema from '../../src/database/schema';
import { DEMO_TABLE_POLICY } from '../../src/modules/demo-tenant/demo-table-policy';
import {
  hashDemoSecrets,
  writeDemoScenario,
} from '../../src/modules/demo-tenant/demo-scenario.writer';
import { buildDemoScenario } from '../../src/modules/demo-tenant/scenario/build-demo-scenario';
import { DemoTenantService } from '../../src/modules/demo-tenant/demo-tenant.service';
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
  const subscriptions = { create: jest.fn().mockResolvedValue({}) };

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
    service = new DemoTenantService(db as any, subscriptions as any);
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

  it('preserves devices, pairing codes, location and subscription', async () => {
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
    beforeAll(async () => {
      await db
        .insert(schema.plans)
        .values({ code: `demo-plan-${Date.now()}`, name: 'Demo plan', priceMonthlyCents: 1 })
        .onConflictDoNothing();
    });

    it('creates a seeded demo tenant and subscribes it', async () => {
      subscriptions.create.mockClear();
      const creds = await service.create({ name: 'Proba Demo' });
      const [tenant] = await db
        .select()
        .from(schema.tenants)
        .where(eq(schema.tenants.id, creds.tenantId));
      expect(tenant).toMatchObject({ isDemo: true, name: 'Proba Demo', demoSeedVersion: 1 });
      expect(subscriptions.create).toHaveBeenCalledWith(
        expect.objectContaining({ tenantId: creds.tenantId })
      );
      const counts = await countTenantRows(db, creds.tenantId);
      expect(counts.orders).toBeGreaterThan(0);
      expect(creds.employees.length).toBeGreaterThan(0);
    });

    it('tears the tenant down when the subscription cannot be created', async () => {
      const before = (await service.list()).length;
      subscriptions.create.mockRejectedValueOnce(new Error('no subscription'));
      await expect(service.create({})).rejects.toThrow('no subscription');
      expect((await service.list()).length).toBe(before);
    });
  });

  it('lists demo tenants only', async () => {
    const real = await populated('list-real', false);
    const demo = await populated('list-demo', true);
    const ids = (await service.list()).map((t) => t.id);
    expect(ids).toContain(demo.tenantId);
    expect(ids).not.toContain(real.tenantId);
  });
});
