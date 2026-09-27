import { sql } from 'drizzle-orm';
import {
  NOT_A_DEMO_TENANT_MESSAGE,
  purgeDemoBusinessData,
  teardownDemoTenant,
} from '../../src/modules/demo-tenant/demo-data-purger';
import {
  hashDemoSecrets,
  writeDemoScenario,
} from '../../src/modules/demo-tenant/demo-scenario.writer';
import { DEMO_TABLE_POLICY } from '../../src/modules/demo-tenant/demo-table-policy';
import { buildDemoScenario } from '../../src/modules/demo-tenant/scenario/build-demo-scenario';
import { closePostgresTestDb, getPostgresTestDb } from './db';
import { countTenantRows, createTenantShell, fillEveryTenantTable } from './demo-fixtures';

/**
 * The destructive paths against three fully populated tenants: two demo, one
 * real. Every tenant-owned table has rows in all three before anything runs
 * (asserted, not assumed), so "unchanged" is a claim about every table, not
 * about the ones the scenario happens to fill.
 */
describe('demo purge / teardown isolation (Postgres)', () => {
  let db: Awaited<ReturnType<typeof getPostgresTestDb>>;
  type Shell = Awaited<ReturnType<typeof createTenantShell>>;
  let demoA: Shell;
  let demoB: Shell;
  let real: Shell;

  const empty = (counts: Record<string, number>) =>
    Object.entries(counts)
      .filter(([, n]) => n === 0)
      .map(([t]) => t);
  const kind = (t: string) => DEMO_TABLE_POLICY[t].kind;
  const auditTotal = async () => {
    const { rows } = (await db.execute(
      sql`select count(*)::int as n from audit_logs`
    )) as unknown as { rows: Array<{ n: number }> };
    return Number(rows[0].n);
  };

  beforeAll(async () => {
    db = await getPostgresTestDb();
    demoA = await createTenantShell(db, 'iso-a', true);
    demoB = await createTenantShell(db, 'iso-b', true);
    real = await createTenantShell(db, 'iso-real', false);
    const scenario = buildDemoScenario(new Date('2026-09-27T15:30:00.000Z'), 11);
    const secrets = await hashDemoSecrets(scenario);
    for (const t of [demoA, demoB, real]) {
      await db.transaction((tx) =>
        writeDemoScenario(tx as any, {
          ...t,
          scenario: buildDemoScenario(scenario.generatedAt, 11),
          secrets,
        })
      );
      await fillEveryTenantTable(db, t.tenantId, t.locationId);
    }
  });

  afterAll(async () => {
    await closePostgresTestDb();
  });

  it('starts with rows in every tenant-owned table for all three tenants', async () => {
    for (const t of [demoA, demoB, real]) {
      expect(empty(await countTenantRows(db, t.tenantId))).toEqual([]);
    }
  });

  it('refuses to purge or tear down a real tenant and changes nothing', async () => {
    const before = await countTenantRows(db, real.tenantId);
    await expect(
      db.transaction((tx) => purgeDemoBusinessData(tx as any, real.tenantId))
    ).rejects.toThrow(NOT_A_DEMO_TENANT_MESSAGE);
    await expect(
      db.transaction((tx) => teardownDemoTenant(tx as any, real.tenantId))
    ).rejects.toThrow(NOT_A_DEMO_TENANT_MESSAGE);
    expect(await countTenantRows(db, real.tenantId)).toEqual(before);
  });

  it('purge empties exactly A’s reset tables and touches nothing else', async () => {
    const aBefore = await countTenantRows(db, demoA.tenantId);
    const bBefore = await countTenantRows(db, demoB.tenantId);
    const realBefore = await countTenantRows(db, real.tenantId);

    await db.transaction((tx) => purgeDemoBusinessData(tx as any, demoA.tenantId));

    const aAfter = await countTenantRows(db, demoA.tenantId);
    for (const [table, n] of Object.entries(aAfter)) {
      const expected = kind(table) === 'reset' ? 0 : aBefore[table];
      expect({ table, n }).toEqual({ table, n: expected });
    }
    expect(await countTenantRows(db, demoB.tenantId)).toEqual(bBefore);
    expect(await countTenantRows(db, real.tenantId)).toEqual(realBefore);
  });

  it('teardown removes all of A, keeps its audit history, and leaves B and the real tenant unchanged', async () => {
    const bBefore = await countTenantRows(db, demoB.tenantId);
    const realBefore = await countTenantRows(db, real.tenantId);
    const auditBefore = await auditTotal();

    await db.transaction((tx) => teardownDemoTenant(tx as any, demoA.tenantId));

    const aAfter = await countTenantRows(db, demoA.tenantId);
    expect(Object.entries(aAfter).filter(([, n]) => n !== 0)).toEqual([]);
    expect(await countTenantRows(db, demoB.tenantId)).toEqual(bBefore);
    expect(await countTenantRows(db, real.tenantId)).toEqual(realBefore);
    // audit_logs rows survive teardown (tenant_id set null), none are deleted.
    expect(await auditTotal()).toBe(auditBefore);
  });
});
