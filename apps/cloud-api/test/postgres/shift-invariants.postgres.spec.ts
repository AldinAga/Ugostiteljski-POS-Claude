import { eq } from 'drizzle-orm';
import * as schema from '../../src/database/schema';
import { ShiftService } from '../../src/modules/shifts/shift.service';
import { RosterService } from '../../src/modules/shifts/shift-roster.service';
import { closePostgresTestDb, getPostgresTestDb } from './db';

/**
 * Postgres-tier invariant spec for C2 (shifts and roster), mirroring the
 * roadmap's own Task 6 pattern (notification-delivery invariants asserted
 * against real rows, not doubles) — see
 * docs/superpowers/plans/2026-09-14-c2-shifts.md, Task 4.
 *
 * This is deliberately NOT a "two clients race" concurrency spec (that shape
 * needs requireRealConcurrency() and a real server — see
 * single-winner-concurrency.postgres.spec.ts). The first block below proves
 * something a service-layer test cannot: that the uniqueness itself is a
 * database-level guarantee that survives even a service rewrite, not merely
 * something the current service implementation happens to prevent by
 * checking first. Two SEQUENTIAL inserts against the same connection are
 * enough to prove that — a real client race would still hit the same
 * constraint, just contending for it instead of queueing for it.
 */
describe('Shift/roster invariants — real SQL', () => {
  let db: Awaited<ReturnType<typeof getPostgresTestDb>>;
  let shifts: ShiftService;
  let roster: RosterService;

  let tenantId: string;
  let locationId: string;
  let employeeId: string;

  beforeAll(async () => {
    db = await getPostgresTestDb();
    roster = new RosterService(db);
    shifts = new ShiftService(db, roster);

    const [tenant] = await db
      .insert(schema.tenants)
      .values({ name: 'Invariant tenant', slug: `invariant-${Date.now()}` })
      .returning();
    tenantId = tenant.id;

    const [legalEntity] = await db
      .insert(schema.legalEntities)
      .values({ tenantId, name: 'Invariant LE', isDefault: true })
      .returning();

    const [location] = await db
      .insert(schema.locations)
      .values({
        tenantId,
        legalEntityId: legalEntity.id,
        name: 'Invariant location',
        code: `invariant-loc-${Date.now()}`,
      })
      .returning();
    locationId = location.id;

    const [employee] = await db
      .insert(schema.employees)
      .values({
        tenantId,
        locationId,
        firstName: 'Invariant',
        lastName: 'Employee',
        email: `invariant-${Date.now()}@example.test`,
        employeeCode: `invariant-${Date.now()}`,
      })
      .returning();
    employeeId = employee.id;
  });

  afterAll(async () => {
    await closePostgresTestDb();
  });

  describe('shifts_one_open_per_employee_idx', () => {
    it('rejects a second OPEN shift for the same (tenant, employee) at the database level', async () => {
      // Insert one directly via SQL — bypassing the service entirely — so
      // this proves the DATABASE enforces the invariant, not that the
      // service happens to check first before inserting.
      await db.insert(schema.shifts).values({
        tenantId,
        locationId,
        employeeId,
        status: 'open',
      });

      // The second insert must fail at the constraint, not merely be
      // rejected by application logic that was never reached.
      //
      // drizzle-orm >=0.45 wraps the raw node-postgres driver error in its
      // own DrizzleQueryError instead of throwing it directly — the
      // Postgres error code (and thus `.code`) now lives on `.cause`, not
      // on the thrown error itself. See hasPgErrorCode in
      // src/common/errors.ts, which every service's unique-violation check
      // now goes through for exactly this reason.
      await expect(
        db.insert(schema.shifts).values({
          tenantId,
          locationId,
          employeeId,
          status: 'open',
        })
      ).rejects.toMatchObject({ cause: { code: '23505' } });

      // Non-vacuity + cleanup for the next case: exactly one open row exists.
      const openRows = await db
        .select()
        .from(schema.shifts)
        .where(eq(schema.shifts.employeeId, employeeId));
      const open = openRows.filter((r: { status: string }) => r.status === 'open');
      expect(open).toHaveLength(1);

      // A SECOND open shift for the SAME employee is fine once the first is
      // closed — proves the index is a partial one (WHERE status = 'open'),
      // not a blanket uniqueness on (tenant, employee) forever.
      await db
        .update(schema.shifts)
        .set({ status: 'closed', clockOutAt: new Date() })
        .where(eq(schema.shifts.id, open[0].id));

      await expect(
        db.insert(schema.shifts).values({ tenantId, locationId, employeeId, status: 'open' })
      ).resolves.toBeDefined();
    });
  });

  describe('shifts reconciliation-row discipline', () => {
    it('never leaves a shift row with clock_out_at set while status is open, or status closed while clock_out_at is null', async () => {
      // A fresh employee, deliberately not `employeeId` above: the previous
      // describe block leaves that one with an open shift (by design, to
      // prove the partial index allows a second open shift once the first
      // closes), and this block's own clockIn would otherwise collide with
      // it — a fixture-ordering accident, not a scoping bug.
      const [reconciliationEmployee] = await db
        .insert(schema.employees)
        .values({
          tenantId,
          locationId,
          firstName: 'Reconciliation',
          lastName: 'Employee',
          email: `reconciliation-${Date.now()}@example.test`,
          employeeCode: `reconciliation-${Date.now()}`,
        })
        .returning();

      // Exercise the real service paths (clockIn / clockOut), not raw SQL —
      // this is asserting what the SERVICE produces, complementing the
      // service-level spec's doubles with a real-row check.
      const opened = await shifts.clockIn({
        tenantId,
        locationId,
        employeeId: reconciliationEmployee.id,
      });
      expect(opened.status).toBe('open');
      expect(opened.clockOutAt).toBeNull();

      const closed = await shifts.clockOut(opened.id, {}, tenantId);
      expect(closed.status).toBe('closed');
      expect(closed.clockOutAt).not.toBeNull();

      // Scan every row this spec's tenant has produced — not just the one
      // just written — the invariant is supposed to hold for ALL of them.
      const rows = await db
        .select()
        .from(schema.shifts)
        .where(eq(schema.shifts.tenantId, tenantId));
      expect(rows.length).toBeGreaterThan(0); // non-vacuity
      for (const row of rows) {
        if (row.status === 'open') {
          expect(row.clockOutAt).toBeNull();
        }
        if (row.status === 'closed') {
          expect(row.clockOutAt).not.toBeNull();
        }
      }
    });
  });

  describe('shift_roster_entries scheduled_end >= scheduled_start', () => {
    it('never creates a roster entry through the service with scheduled_end before scheduled_start', async () => {
      // Re-asserted here against real rows, since the service spec's own
      // rejection test uses a mocked db — this proves no roster_entries row
      // the SERVICE created ever violates the ordering, scanning every row
      // this spec's tenant produced.
      await roster.createEntry({
        tenantId,
        locationId,
        employeeId,
        scheduledStart: new Date('2026-03-01T08:00:00Z'),
        scheduledEnd: new Date('2026-03-01T16:00:00Z'),
      });

      await expect(
        roster.createEntry({
          tenantId,
          locationId,
          employeeId,
          scheduledStart: new Date('2026-03-02T16:00:00Z'),
          scheduledEnd: new Date('2026-03-02T08:00:00Z'),
        })
      ).rejects.toThrow();

      const rows = await db
        .select()
        .from(schema.shiftRosterEntries)
        .where(eq(schema.shiftRosterEntries.tenantId, tenantId));
      expect(rows.length).toBeGreaterThan(0); // non-vacuity
      for (const row of rows) {
        expect(new Date(row.scheduledEnd).getTime()).toBeGreaterThan(
          new Date(row.scheduledStart).getTime()
        );
      }
    });
  });
});
