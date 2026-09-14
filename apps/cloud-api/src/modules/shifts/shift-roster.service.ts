import {
  BadRequestException,
  ConflictException,
  Inject,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import * as schema from '../../database/schema';
import { and, eq, gte, lte } from 'drizzle-orm';

const DEFAULT_PAGE_SIZE = 50;
const MAX_PAGE_SIZE = 200;

/**
 * The roster — shifts planned ahead of time by a manager. A roster entry is
 * advisory, not a precondition for clocking in (see
 * docs/superpowers/plans/2026-09-14-c2-shifts.md, Open Question 4): an
 * employee can clock in with no matching roster row at all.
 *
 * Kept out of ShiftService deliberately — the roster is written by a
 * different author (a manager, ahead of time) than a shift (the employee's
 * own clock-in/out), and the two have independent lifecycles.
 */
@Injectable()
export class RosterService {
  constructor(@Inject('DRIZZLE_DB') private db: any) {}

  async createEntry(data: {
    tenantId: string;
    locationId: string;
    employeeId: string;
    roleId?: string;
    scheduledStart: Date;
    scheduledEnd: Date;
    note?: string;
    createdByEmployeeId?: string;
  }) {
    if (data.scheduledEnd <= data.scheduledStart) {
      throw new BadRequestException('Kraj smene mora biti posle početka smene');
    }
    await this.assertLocationBelongsToTenant(this.db, data.locationId, data.tenantId);
    await this.assertEmployeeBelongsToTenant(this.db, data.employeeId, data.tenantId);

    const now = new Date();
    const [entry] = await this.db
      .insert(schema.shiftRosterEntries)
      .values({
        id: crypto.randomUUID(),
        tenantId: data.tenantId,
        locationId: data.locationId,
        employeeId: data.employeeId,
        roleId: data.roleId,
        scheduledStart: data.scheduledStart,
        scheduledEnd: data.scheduledEnd,
        status: 'scheduled',
        note: data.note,
        createdByEmployeeId: data.createdByEmployeeId,
        createdAt: now,
        updatedAt: now,
      })
      .returning();
    return entry;
  }

  async listEntries(filters: {
    tenantId: string;
    locationId?: string;
    employeeId?: string;
    from?: Date;
    to?: Date;
    status?: string;
    page?: number;
    pageSize?: number;
  }) {
    const predicates = this.buildFilterPredicates(filters);
    const page = this.clampPage(filters.page);
    const pageSize = this.clampPageSize(filters.pageSize);
    return this.db
      .select()
      .from(schema.shiftRosterEntries)
      .where(and(...predicates))
      .orderBy(schema.shiftRosterEntries.scheduledStart)
      .limit(pageSize)
      .offset((page - 1) * pageSize);
  }

  async countEntries(filters: {
    tenantId: string;
    locationId?: string;
    employeeId?: string;
    from?: Date;
    to?: Date;
    status?: string;
  }) {
    const predicates = this.buildFilterPredicates(filters);
    const rows = await this.db
      .select()
      .from(schema.shiftRosterEntries)
      .where(and(...predicates));
    return rows.length;
  }

  /**
   * Cancels a roster entry. Claim-update, not check-then-write — same shape
   * as PaymentService.reconcileCashSession: the UPDATE itself is conditional
   * on `status = 'scheduled'`, and a zero-row result falls back to a scoped
   * read to report WHY (not found vs. already fulfilled/no-show/cancelled),
   * never a blind read-then-write.
   */
  async cancelEntry(id: string, tenantId: string) {
    const [cancelled] = await this.db
      .update(schema.shiftRosterEntries)
      .set({ status: 'cancelled', updatedAt: new Date() })
      .where(
        and(
          eq(schema.shiftRosterEntries.id, id),
          eq(schema.shiftRosterEntries.tenantId, tenantId),
          eq(schema.shiftRosterEntries.status, 'scheduled')
        )
      )
      .returning();

    if (!cancelled) {
      const entry = await this.ensureEntry(id, tenantId);
      if (entry.status !== 'scheduled') {
        throw new ConflictException('Unos u rasporedu više nije u statusu "zakazano"');
      }
      throw new ConflictException('Otkazivanje unosa u rasporedu nije uspelo');
    }
    return cancelled;
  }

  /**
   * Best-effort claim used by ShiftService.clockIn when a shift is opened
   * against a specific roster entry. Deliberately does NOT throw on failure
   * — the caller (an employee physically present) must not be blocked by a
   * roster row someone else already claimed or cancelled.
   */
  async tryFulfillEntry(id: string, tenantId: string, db: any = this.db) {
    const [fulfilled] = await db
      .update(schema.shiftRosterEntries)
      .set({ status: 'fulfilled', updatedAt: new Date() })
      .where(
        and(
          eq(schema.shiftRosterEntries.id, id),
          eq(schema.shiftRosterEntries.tenantId, tenantId),
          eq(schema.shiftRosterEntries.status, 'scheduled')
        )
      )
      .returning();
    return fulfilled ?? null;
  }

  private async ensureEntry(id: string, tenantId: string) {
    const [entry] = await this.db
      .select()
      .from(schema.shiftRosterEntries)
      .where(
        and(eq(schema.shiftRosterEntries.id, id), eq(schema.shiftRosterEntries.tenantId, tenantId))
      )
      .limit(1);
    if (!entry) throw new NotFoundException('Unos u rasporedu nije pronađen');
    return entry;
  }

  private buildFilterPredicates(filters: {
    tenantId: string;
    locationId?: string;
    employeeId?: string;
    from?: Date;
    to?: Date;
    status?: string;
  }) {
    const predicates = [eq(schema.shiftRosterEntries.tenantId, filters.tenantId)];
    if (filters.locationId)
      predicates.push(eq(schema.shiftRosterEntries.locationId, filters.locationId));
    if (filters.employeeId)
      predicates.push(eq(schema.shiftRosterEntries.employeeId, filters.employeeId));
    if (filters.status)
      predicates.push(eq(schema.shiftRosterEntries.status, filters.status as any));
    if (filters.from) predicates.push(gte(schema.shiftRosterEntries.scheduledStart, filters.from));
    if (filters.to) predicates.push(lte(schema.shiftRosterEntries.scheduledStart, filters.to));
    return predicates;
  }

  // Reference integrity: location must belong to the tenant.
  private async assertLocationBelongsToTenant(db: any, locationId: string, tenantId: string) {
    const location = await db.query.locations.findFirst({
      where: (fields: any, { and, eq }: any) =>
        and(eq(fields.id, locationId), eq(fields.tenantId, tenantId)),
    });
    if (!location) throw new BadRequestException('Lokacija ne pripada ovom tenantu');
  }

  // Reference integrity: employee must belong to the tenant.
  private async assertEmployeeBelongsToTenant(db: any, employeeId: string, tenantId: string) {
    const employee = await db.query.employees.findFirst({
      where: (fields: any, { and, eq }: any) =>
        and(eq(fields.id, employeeId), eq(fields.tenantId, tenantId)),
    });
    if (!employee) throw new BadRequestException('Zaposleni ne pripada ovom tenantu');
  }

  private clampPage(page?: number): number {
    if (page === undefined || page === null) return 1;
    return Math.max(Math.trunc(page), 1);
  }

  private clampPageSize(pageSize?: number): number {
    if (pageSize === undefined || pageSize === null) return DEFAULT_PAGE_SIZE;
    return Math.min(Math.max(Math.trunc(pageSize), 1), MAX_PAGE_SIZE);
  }
}
