import { randomUUID } from 'crypto';
import { sql } from 'drizzle-orm';
import { OnboardingService } from '../../src/modules/onboarding/onboarding.service';
import { closePostgresTestDb, getPostgresTestDb } from './db';

/**
 * The (tenant_id, step_key) primary key is the claim that makes every wizard step idempotent.
 * These specs run sequentially on purpose: the claim is a single INSERT ... ON CONFLICT
 * statement, so its guarantee is the database's, and a sequential double call already trips it
 * (the mutation in the task report drops the ON CONFLICT clause and fails here).
 */
describe('onboarding_steps claim', () => {
  const tenantA = randomUUID();
  const tenantB = randomUUID();
  let service: OnboardingService;
  let db: Awaited<ReturnType<typeof getPostgresTestDb>>;

  async function claim(
    tenantId: string,
    key: Parameters<OnboardingService['claimStep']>[2],
    status: 'done' | 'skipped',
    ref: string | null = null
  ): Promise<boolean> {
    return db.transaction((tx) => service.claimStep(tx, tenantId, key, status, ref));
  }

  async function rowCount(tenantId: string, key: string): Promise<number> {
    const res: any = await db.execute(
      sql`select count(*)::int as n from onboarding_steps where tenant_id = ${tenantId} and step_key = ${key}`
    );
    return res.rows[0].n;
  }

  beforeAll(async () => {
    db = await getPostgresTestDb();
    service = new OnboardingService(db as any);
    for (const t of [tenantA, tenantB]) {
      await db.execute(
        sql`insert into tenants (id, name, slug) values (${t}, 'Onboarding', ${'onb-' + t})`
      );
    }
  });

  afterAll(async () => {
    await closePostgresTestDb();
  });

  it('claimStep returns true once and false on the second call', async () => {
    const first = await claim(tenantA, 'tables', 'done');
    const second = await claim(tenantA, 'tables', 'done');

    expect([first, second]).toEqual([true, false]);
    expect(await rowCount(tenantA, 'tables')).toBe(1);
  });

  it("progress of tenant A never shows tenant B's steps", async () => {
    expect(await claim(tenantB, 'menu', 'done', 'sample')).toBe(true);

    const a = await service.getProgress(tenantA);
    const b = await service.getProgress(tenantB);

    expect(a.steps.find((s) => s.key === 'menu')?.status).toBe('pending');
    expect(b.steps.find((s) => s.key === 'menu')?.status).toBe('done');
  });

  it('skip then do wins once', async () => {
    const skipped = await claim(tenantA, 'stations', 'skipped');
    const done = await claim(tenantA, 'stations', 'done');
    const again = await claim(tenantA, 'stations', 'done');

    expect([skipped, done, again]).toEqual([true, true, false]);
    const progress = await service.getProgress(tenantA);
    expect(progress.steps.find((s) => s.key === 'stations')?.status).toBe('done');
  });

  it('a skip never overwrites a step that is already done or skipped', async () => {
    expect(await claim(tenantA, 'connect', 'done')).toBe(true);
    expect(await claim(tenantA, 'connect', 'skipped')).toBe(false);
    expect(await claim(tenantA, 'owner_pin', 'skipped')).toBe(true);
    expect(await claim(tenantA, 'owner_pin', 'skipped')).toBe(false);

    const progress = await service.getProgress(tenantA);
    expect(progress.steps.find((s) => s.key === 'connect')?.status).toBe('done');
    expect(progress.steps.find((s) => s.key === 'owner_pin')?.status).toBe('skipped');
  });

  it('setResultRef records what the winner created, and locationId reads it back', async () => {
    const locationId = randomUUID();
    expect(await claim(tenantB, 'location', 'done')).toBe(true);
    await db.transaction((tx) => service.setResultRef(tx, tenantB, 'location', locationId));

    const progress = await service.getProgress(tenantB);

    expect(progress.locationId).toBe(locationId);
  });

  it('setResultRef on a step nobody claimed fails loudly', async () => {
    await expect(
      db.transaction((tx) => service.setResultRef(tx, tenantA, 'location', randomUUID()))
    ).rejects.toThrow(/location/);
  });

  it('rejects a status outside done/skipped at the database', async () => {
    await expect(
      db.execute(
        sql`insert into onboarding_steps (tenant_id, step_key, status) values (${tenantA}, 'zzz', 'pending')`
      )
    ).rejects.toThrow();
  });

  it('removes a tenant onboarding rows with the tenant', async () => {
    const t = randomUUID();
    await db.execute(
      sql`insert into tenants (id, name, slug) values (${t}, 'Gone', ${'gone-' + t})`
    );
    await claim(t, 'menu', 'done');
    await db.execute(sql`delete from tenants where id = ${t}`);

    expect(await rowCount(t, 'menu')).toBe(0);
  });
});
