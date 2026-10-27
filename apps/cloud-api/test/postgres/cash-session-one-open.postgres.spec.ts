import { and, eq, sql } from 'drizzle-orm';
import * as schema from '../../src/database/schema';
import {
  CashSessionAlreadyOpenError,
  PaymentService,
} from '../../src/modules/payments/payment.service';
import { requireRealConcurrency } from './concurrency-guard';
import { closePostgresTestDb, getPostgresTestDb, readMigrationFiles } from './db';

/**
 * One open cash shift per location (migration 0045). Opening a shift used to be a bare INSERT, so
 * every press of "Otvori smenu" — and two tills that both saw "no shift" — created another open
 * row for the same location. The partial unique index makes the INSERT the claim; these run the
 * real index, which no fake-DB harness evaluates.
 */
describe('Cash sessions: one open shift per location (Postgres)', () => {
  let db: Awaited<ReturnType<typeof getPostgresTestDb>>;
  let payments: PaymentService;

  beforeAll(async () => {
    db = await getPostgresTestDb();
    payments = new PaymentService(db);
  });

  afterAll(async () => {
    await closePostgresTestDb();
  });

  async function seed() {
    const suffix = `cs1-${Date.now()}-${Math.random().toString(36).slice(2)}`;
    const [tenant] = await db
      .insert(schema.tenants)
      .values({ name: `Tenant ${suffix}`, slug: `tenant-${suffix}` })
      .returning();
    const [legalEntity] = await db
      .insert(schema.legalEntities)
      .values({ tenantId: tenant.id, name: `LE ${suffix}`, isDefault: true })
      .returning();
    const location = async (code: string) => {
      const [row] = await db
        .insert(schema.locations)
        .values({
          tenantId: tenant.id,
          legalEntityId: legalEntity.id,
          name: `Location ${code} ${suffix}`,
          code: `${code}-${suffix}`,
        })
        .returning();
      return row.id as string;
    };
    return {
      tenantId: tenant.id as string,
      locationId: await location('a'),
      otherLocationId: await location('b'),
    };
  }

  async function openCount(tenantId: string, locationId: string) {
    const rows = await db
      .select({ id: schema.cashSessions.id })
      .from(schema.cashSessions)
      .where(
        and(
          eq(schema.cashSessions.tenantId, tenantId),
          eq(schema.cashSessions.locationId, locationId),
          eq(schema.cashSessions.status, 'open')
        )
      );
    return rows.length;
  }

  it('refuses a second open shift for the same location with 409 CASH_SESSION_ALREADY_OPEN', async () => {
    const s = await seed();
    await payments.openCashSession({ tenantId: s.tenantId, locationId: s.locationId });

    const second = payments.openCashSession({
      tenantId: s.tenantId,
      locationId: s.locationId,
      openingFloatMinor: 500000,
    });
    await expect(second).rejects.toBeInstanceOf(CashSessionAlreadyOpenError);
    await expect(second).rejects.toMatchObject({
      status: 409,
      response: {
        code: 'CASH_SESSION_ALREADY_OPEN',
        message: 'Smena je već otvorena na ovom lokalu. Kliknite Proveri ponovo.',
      },
    });
    expect(await openCount(s.tenantId, s.locationId)).toBe(1);
    // The refused open's float movement rolled back with it: no orphan open_float.
    const floats = await db
      .select({ id: schema.cashMovements.id })
      .from(schema.cashMovements)
      .innerJoin(
        schema.cashSessions,
        eq(schema.cashMovements.cashSessionId, schema.cashSessions.id)
      )
      .where(eq(schema.cashSessions.locationId, s.locationId));
    expect(floats).toHaveLength(0);
  });

  it('lets another location of the same tenant open its own shift', async () => {
    const s = await seed();
    await payments.openCashSession({ tenantId: s.tenantId, locationId: s.locationId });

    const other = await payments.openCashSession({
      tenantId: s.tenantId,
      locationId: s.otherLocationId,
    });

    expect(other.status).toBe('open');
    expect(await openCount(s.tenantId, s.locationId)).toBe(1);
    expect(await openCount(s.tenantId, s.otherLocationId)).toBe(1);
  });

  it('allows a new shift once the previous one is closed', async () => {
    const s = await seed();
    const first = await payments.openCashSession({
      tenantId: s.tenantId,
      locationId: s.locationId,
    });
    await payments.closeCashSession(first.id, { closingCountMinor: 0 }, s.tenantId);

    const next = await payments.openCashSession({ tenantId: s.tenantId, locationId: s.locationId });

    expect(next.id).not.toBe(first.id);
    expect(await openCount(s.tenantId, s.locationId)).toBe(1);
  });

  it('the migration refuses to build the index over existing duplicates instead of touching them', async () => {
    const migration = readMigrationFiles().find(
      (m) => m.tag === '0045_cash_session_one_open_per_location'
    );
    expect(migration).toBeDefined();
    const [duplicateCheck] = migration!.statements;
    const s = await seed();
    const ROLLBACK = new Error('rollback on purpose');

    // Recreate the pre-0045 state inside a transaction that is always rolled back: no index, two
    // open shifts on one location. The check must name the location and stop.
    const outcome = await db
      .transaction(async (tx) => {
        await tx.execute(sql.raw('DROP INDEX "cash_sessions_one_open_per_location_idx"'));
        await tx.insert(schema.cashSessions).values([
          { tenantId: s.tenantId, locationId: s.locationId, status: 'open' },
          { tenantId: s.tenantId, locationId: s.locationId, status: 'open' },
        ]);
        let failure: unknown;
        await tx.execute(sql.raw('SAVEPOINT dupcheck'));
        try {
          await tx.execute(sql.raw(duplicateCheck));
        } catch (err) {
          failure = err;
        }
        await tx.execute(sql.raw('ROLLBACK TO SAVEPOINT dupcheck'));
        // Both rows are still there: the migration reports, it never closes or deletes.
        const left = await tx
          .select({ id: schema.cashSessions.id })
          .from(schema.cashSessions)
          .where(eq(schema.cashSessions.locationId, s.locationId));
        throw Object.assign(ROLLBACK, { failure, left: left.length });
      })
      .catch((err: any) => err);

    expect(outcome).toBe(ROLLBACK);
    const failure = (outcome as any).failure;
    const message = String(failure?.message ?? '') + String(failure?.cause?.message ?? '');
    expect(message).toContain('more than one open shift per location');
    expect(message).toContain(s.locationId);
    expect((outcome as any).left).toBe(2);
    // The rollback restored the index: a second open is refused again.
    await payments.openCashSession({ tenantId: s.tenantId, locationId: s.otherLocationId });
    await expect(
      payments.openCashSession({ tenantId: s.tenantId, locationId: s.otherLocationId })
    ).rejects.toBeInstanceOf(CashSessionAlreadyOpenError);
  });

  describe('under real concurrency', () => {
    beforeAll(() => {
      requireRealConcurrency();
    });

    it('two tills opening at the same instant: exactly one shift opens, the other gets 409', async () => {
      const s = await seed();
      // Separate service instances on the shared pool: each call runs its own transaction on
      // its own connection, so the two INSERTs genuinely contend on the index.
      const results = await Promise.allSettled([
        new PaymentService(db).openCashSession({ tenantId: s.tenantId, locationId: s.locationId }),
        new PaymentService(db).openCashSession({ tenantId: s.tenantId, locationId: s.locationId }),
      ]);

      const fulfilled = results.filter((r) => r.status === 'fulfilled');
      const rejected = results.filter((r) => r.status === 'rejected') as PromiseRejectedResult[];
      expect(fulfilled).toHaveLength(1);
      expect(rejected).toHaveLength(1);
      expect(rejected[0].reason).toBeInstanceOf(CashSessionAlreadyOpenError);
      expect(await openCount(s.tenantId, s.locationId)).toBe(1);
    });
  });
});
