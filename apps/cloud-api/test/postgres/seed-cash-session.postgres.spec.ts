import { and, eq } from 'drizzle-orm';
import * as schema from '../../src/database/schema';
import { ensureDemoCashSession } from '../../src/database/seed-cash-session';
import { closePostgresTestDb, getPostgresTestDb } from './db';

/**
 * The POS demo seed runs on every deploy day, and its cash-session section used to insert a new
 * open shift (plus opening float) each time: staging's demo location had four open shifts. With
 * migration 0045 only one open shift per location is allowed, so a re-run must reuse it — or the
 * whole seed transaction fails with 23505.
 */
describe('POS demo seed: the open cash shift is reused on a re-run (Postgres)', () => {
  let db: Awaited<ReturnType<typeof getPostgresTestDb>>;

  beforeAll(async () => {
    db = await getPostgresTestDb();
  });

  afterAll(async () => {
    await closePostgresTestDb();
  });

  async function seed() {
    const suffix = `seedcs-${Date.now()}-${Math.random().toString(36).slice(2)}`;
    const [tenant] = await db
      .insert(schema.tenants)
      .values({ name: `Tenant ${suffix}`, slug: `tenant-${suffix}` })
      .returning();
    const [legalEntity] = await db
      .insert(schema.legalEntities)
      .values({ tenantId: tenant.id, name: `LE ${suffix}`, isDefault: true })
      .returning();
    const [location] = await db
      .insert(schema.locations)
      .values({
        tenantId: tenant.id,
        legalEntityId: legalEntity.id,
        name: `Location ${suffix}`,
        code: `loc-${suffix}`,
      })
      .returning();
    const [employee] = await db
      .insert(schema.employees)
      .values({
        tenantId: tenant.id,
        locationId: location.id,
        firstName: 'Jelena',
        lastName: suffix,
        email: `cashier-${suffix}@example.test`,
        employeeCode: `emp-${suffix}`,
      })
      .returning();
    return {
      tenantId: tenant.id as string,
      locationId: location.id as string,
      employeeId: employee.id as string,
    };
  }

  /** The seed's section, run the way main() runs it: inside one transaction per seed run. */
  const runSection = (s: Awaited<ReturnType<typeof seed>>) =>
    db.transaction((tx) =>
      ensureDemoCashSession(tx, { ...s, openingFloatMinor: 2_000_000, at: new Date() })
    );

  async function sessions(locationId: string) {
    return db
      .select({ id: schema.cashSessions.id, status: schema.cashSessions.status })
      .from(schema.cashSessions)
      .where(eq(schema.cashSessions.locationId, locationId));
  }

  async function openFloats(sessionId: string) {
    return db
      .select({ id: schema.cashMovements.id })
      .from(schema.cashMovements)
      .where(
        and(
          eq(schema.cashMovements.cashSessionId, sessionId),
          eq(schema.cashMovements.type, 'open_float')
        )
      );
  }

  it('running the section twice leaves exactly one open shift with one opening float', async () => {
    const s = await seed();

    const first = await runSection(s);
    const second = await runSection(s);

    expect(first.created).toBe(true);
    expect(second).toEqual({ id: first.id, created: false });
    expect(await sessions(s.locationId)).toEqual([{ id: first.id, status: 'open' }]);
    expect(await openFloats(first.id)).toHaveLength(1);
  });

  it('a closed shift is not reused: the next run opens a new one', async () => {
    const s = await seed();
    const first = await runSection(s);
    await db
      .update(schema.cashSessions)
      .set({ status: 'closed', closedAt: new Date() })
      .where(eq(schema.cashSessions.id, first.id));

    const next = await runSection(s);

    expect(next.created).toBe(true);
    expect(next.id).not.toBe(first.id);
    const rows = await sessions(s.locationId);
    expect(rows.filter((r) => r.status === 'open')).toEqual([{ id: next.id, status: 'open' }]);
  });

  it('another location of the same tenant gets its own shift', async () => {
    const s = await seed();
    const [otherLocation] = await db
      .insert(schema.locations)
      .values({
        tenantId: s.tenantId,
        legalEntityId: (
          await db
            .select({ legalEntityId: schema.locations.legalEntityId })
            .from(schema.locations)
            .where(eq(schema.locations.id, s.locationId))
        )[0].legalEntityId,
        name: `Other ${s.locationId}`,
        code: `other-${s.locationId}`,
      })
      .returning();

    const a = await runSection(s);
    const b = await runSection({ ...s, locationId: otherLocation.id as string });

    expect(b.created).toBe(true);
    expect(b.id).not.toBe(a.id);
  });
});
