import { eq } from 'drizzle-orm';
import * as schema from '../../src/database/schema';
import { ensureModifier } from '../../src/database/seed-modifiers';
import { closePostgresTestDb, getPostgresTestDb } from './db';

/**
 * The POS demo seed runs on every deploy day. It wrote each modifier option with a new uuid and
 * `onConflictDoNothing()`, which never fires because `modifiers` has no unique key over
 * (group_id, name): staging's demo menu ended up with every option four times.
 */
describe('POS demo seed: modifier options are not duplicated on a re-run (Postgres)', () => {
  let db: Awaited<ReturnType<typeof getPostgresTestDb>>;

  beforeAll(async () => {
    db = await getPostgresTestDb();
  });

  afterAll(async () => {
    await closePostgresTestDb();
  });

  async function makeGroup() {
    const suffix = `seedmod-${Date.now()}-${Math.random().toString(36).slice(2)}`;
    const [tenant] = await db
      .insert(schema.tenants)
      .values({ name: `Tenant ${suffix}`, slug: `tenant-${suffix}` })
      .returning();
    const [group] = await db
      .insert(schema.modifierGroups)
      .values({ tenantId: tenant.id, code: 'MILK', name: 'Mleko' })
      .returning();
    return group;
  }

  const options = [
    { name: 'Kravlje', priceDeltaMinor: 0, isDefault: true, displayOrder: 1 },
    { name: 'Ovseno', priceDeltaMinor: 5000, isDefault: false, displayOrder: 2 },
  ];

  async function runSeedSection(groupId: string) {
    for (const o of options) await ensureModifier(db, { groupId, ...o, at: new Date() });
  }

  it('keeps one row per option after the seed section runs twice', async () => {
    const group = await makeGroup();
    await runSeedSection(group.id);
    await runSeedSection(group.id);

    const rows = await db
      .select()
      .from(schema.modifiers)
      .where(eq(schema.modifiers.groupId, group.id));
    expect(rows.map((r) => r.name).sort()).toEqual(['Kravlje', 'Ovseno']);
  });

  it('does not overwrite an option the owner edited', async () => {
    const group = await makeGroup();
    await runSeedSection(group.id);
    await db
      .update(schema.modifiers)
      .set({ priceDeltaMinor: 9900 })
      .where(eq(schema.modifiers.groupId, group.id));
    await runSeedSection(group.id);

    const rows = await db
      .select()
      .from(schema.modifiers)
      .where(eq(schema.modifiers.groupId, group.id));
    expect(rows).toHaveLength(2);
    expect(rows.every((r) => r.priceDeltaMinor === 9900)).toBe(true);
  });

  it('keeps same-named options in different groups apart', async () => {
    const a = await makeGroup();
    const b = await makeGroup();
    await runSeedSection(a.id);
    await runSeedSection(b.id);
    for (const g of [a, b]) {
      const rows = await db
        .select()
        .from(schema.modifiers)
        .where(eq(schema.modifiers.groupId, g.id));
      expect(rows).toHaveLength(2);
    }
  });
});
