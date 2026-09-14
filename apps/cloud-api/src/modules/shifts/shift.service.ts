import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Inject,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import * as schema from '../../database/schema';
import { and, eq, gte, lte } from 'drizzle-orm';
import { RosterService } from './shift-roster.service';
import { errorMessage, hasPgErrorCode } from '../../common/errors';
import { NotificationsService } from '../notifications/notifications.service';

const DEFAULT_PAGE_SIZE = 50;
const MAX_PAGE_SIZE = 200;

// Postgres unique_violation — same convention as CatalogService/OrderService/
// KdsService (see catalog.service.ts's throwConflictIfUnique).
const PG_UNIQUE_VIOLATION = '23505';

/**
 * The fact — what actually happened / is happening. A `shifts` row is
 * created at clock-in and closed at clock-out, independent of any roster
 * entry and independent of any cash session (see
 * docs/superpowers/plans/2026-09-14-c2-shifts.md, Open Question 3).
 */
@Injectable()
export class ShiftService {
  private readonly logger = new Logger(ShiftService.name);

  constructor(
    @Inject('DRIZZLE_DB') private db: any,
    private readonly rosterService: RosterService,
    // Optional for the same reason as PaymentService's own notifications
    // param: a raw `new ShiftService(db, roster)` keeps working in unit
    // tests that don't care about notifications. Nest DI always supplies the
    // real singleton via ShiftsModule's NotificationsModule import.
    private readonly notifications?: NotificationsService
  ) {}

  /**
   * Opens a shift. The concurrency guard is the unique partial index
   * `shifts_one_open_per_employee_idx` (tenant_id, employee_id) WHERE
   * status = 'open' — this INSERT is the claim; a second concurrent clock-in
   * for the same employee fails the constraint instead of racing a
   * read-then-insert check (see PaymentService.closeCashSession's doc
   * comment for why check-then-write is rejected in this codebase).
   */
  async clockIn(data: {
    tenantId: string;
    locationId: string;
    employeeId: string;
    roleId?: string;
    rosterEntryId?: string;
    openedByEmployeeId?: string;
    note?: string;
  }) {
    await this.assertLocationBelongsToTenant(this.db, data.locationId, data.tenantId);
    await this.assertEmployeeBelongsToTenant(this.db, data.employeeId, data.tenantId);

    const now = new Date();
    let shift: any;
    try {
      const [inserted] = await this.db
        .insert(schema.shifts)
        .values({
          id: crypto.randomUUID(),
          tenantId: data.tenantId,
          locationId: data.locationId,
          employeeId: data.employeeId,
          rosterEntryId: data.rosterEntryId,
          roleId: data.roleId,
          status: 'open',
          clockInAt: now,
          openedByEmployeeId: data.openedByEmployeeId,
          note: data.note,
          createdAt: now,
          updatedAt: now,
        })
        .returning();
      shift = inserted;
    } catch (err) {
      this.throwConflictIfUnique(err, 'Zaposleni je već na smeni');
    }

    // Best-effort roster claim — a failure here (already fulfilled/cancelled
    // by someone else) must not fail the clock-in itself: the employee is
    // physically present regardless of the roster row's state. Deliberately
    // outside the shift-insert transaction for the same reason: this is
    // advisory bookkeeping, not part of what makes the clock-in valid.
    if (data.rosterEntryId) {
      try {
        const fulfilled = await this.rosterService.tryFulfillEntry(
          data.rosterEntryId,
          data.tenantId
        );
        if (!fulfilled) {
          this.logger.warn(
            `Roster entry ${data.rosterEntryId} could not be claimed as fulfilled by shift ${shift.id} (already fulfilled/cancelled) — clock-in proceeds unlinked in spirit, though the FK is kept`
          );
        }
      } catch (err) {
        this.logger.warn(
          `Failed to claim roster entry ${data.rosterEntryId} for shift ${shift.id}: ${errorMessage(err)}`
        );
      }
    }

    // Deliberately AFTER the insert has committed — same contract as
    // PaymentService.raiseCashDifferenceEvent: a notification-pipeline
    // failure can never fail a clock-in that already succeeded.
    await this.raiseShiftEvent('work_shift.opened', 'Smena je otvorena', shift);

    return shift;
  }

  /**
   * Closes a shift. Claim-update, not check-then-write: the UPDATE is
   * conditional on `status = 'open'` (and, for a self-service close, on
   * `employee_id = requestingEmployeeId` too — folding the ownership check
   * into the same atomic predicate rather than checking it first and racing
   * the close). A zero-row result falls back to a scoped read to report WHY:
   * not found, already closed, or (self-service only) not your shift.
   */
  async clockOut(
    id: string,
    data: { closedByEmployeeId?: string; note?: string; requestingEmployeeId?: string },
    tenantId: string
  ) {
    const predicates = [
      eq(schema.shifts.id, id),
      eq(schema.shifts.tenantId, tenantId),
      eq(schema.shifts.status, 'open'),
    ];
    if (data.requestingEmployeeId) {
      predicates.push(eq(schema.shifts.employeeId, data.requestingEmployeeId));
    }

    const now = new Date();
    const [closed] = await this.db
      .update(schema.shifts)
      .set({
        status: 'closed',
        clockOutAt: now,
        closedByEmployeeId: data.closedByEmployeeId,
        note: data.note,
        updatedAt: now,
      })
      .where(and(...predicates))
      .returning();

    if (!closed) {
      const shift = await this.ensureShift(id, tenantId);
      if (data.requestingEmployeeId && shift.employeeId !== data.requestingEmployeeId) {
        throw new ForbiddenException('Ne možete zatvoriti tuđu smenu');
      }
      if (shift.status !== 'open') {
        throw new BadRequestException('Smena nije otvorena');
      }
      // Reachable only under a race that resolves between the read above and
      // here — i.e. effectively never. Throwing beats returning undefined:
      // this method must not report success it cannot evidence.
      throw new ConflictException('Zatvaranje smene nije uspelo');
    }

    await this.raiseShiftEvent('work_shift.closed', 'Smena je zatvorena', closed);

    return closed;
  }

  /**
   * Notification-engine producer for the `shifts` category, `work_shift.*`
   * events (catalog entries in DEFAULT_RULE_CATALOG). Follows
   * PaymentService.raiseCashDifferenceEvent's contract exactly: emit the raw
   * fact, let the rule's own `conditions` decide whether it's worth
   * surfacing, wrap in try/catch so a notification failure can never fail
   * a clock-in/out that already committed.
   */
  private async raiseShiftEvent(
    eventType: 'work_shift.opened' | 'work_shift.closed',
    title: string,
    shift: { id: string; tenantId?: string | null; locationId?: string | null; employeeId?: string }
  ) {
    if (!this.notifications) return;
    if (!shift?.tenantId) return;
    try {
      await this.notifications.raiseEvent({
        tenantId: shift.tenantId,
        eventType,
        dedupKey: `${eventType}:${shift.id}`,
        locationId: shift.locationId ?? undefined,
        title,
        body: title,
        payload: { shiftId: shift.id, employeeId: shift.employeeId },
      });
    } catch (err) {
      this.logger.warn(`Failed to raise ${eventType} for shift ${shift.id}: ${errorMessage(err)}`);
    }
  }

  async getCurrentShift(employeeId: string, tenantId: string) {
    const [shift] = await this.db
      .select()
      .from(schema.shifts)
      .where(
        and(
          eq(schema.shifts.employeeId, employeeId),
          eq(schema.shifts.tenantId, tenantId),
          eq(schema.shifts.status, 'open')
        )
      )
      .limit(1);
    if (!shift) throw new NotFoundException('Nema otvorene smene');
    return shift;
  }

  async listShifts(filters: {
    tenantId: string;
    locationId?: string;
    employeeId?: string;
    status?: string;
    from?: Date;
    to?: Date;
    page?: number;
    pageSize?: number;
  }) {
    const predicates = this.buildFilterPredicates(filters);
    const page = this.clampPage(filters.page);
    const pageSize = this.clampPageSize(filters.pageSize);
    return this.db
      .select()
      .from(schema.shifts)
      .where(and(...predicates))
      .orderBy(schema.shifts.clockInAt)
      .limit(pageSize)
      .offset((page - 1) * pageSize);
  }

  async countShifts(filters: {
    tenantId: string;
    locationId?: string;
    employeeId?: string;
    status?: string;
    from?: Date;
    to?: Date;
  }) {
    const predicates = this.buildFilterPredicates(filters);
    const rows = await this.db
      .select()
      .from(schema.shifts)
      .where(and(...predicates));
    return rows.length;
  }

  async ensureShift(id: string, tenantId: string) {
    const [shift] = await this.db
      .select()
      .from(schema.shifts)
      .where(and(eq(schema.shifts.id, id), eq(schema.shifts.tenantId, tenantId)))
      .limit(1);
    if (!shift) throw new NotFoundException('Smena nije pronađena');
    return shift;
  }

  private buildFilterPredicates(filters: {
    tenantId: string;
    locationId?: string;
    employeeId?: string;
    status?: string;
    from?: Date;
    to?: Date;
  }) {
    const predicates = [eq(schema.shifts.tenantId, filters.tenantId)];
    if (filters.locationId) predicates.push(eq(schema.shifts.locationId, filters.locationId));
    if (filters.employeeId) predicates.push(eq(schema.shifts.employeeId, filters.employeeId));
    if (filters.status) predicates.push(eq(schema.shifts.status, filters.status as any));
    if (filters.from) predicates.push(gte(schema.shifts.clockInAt, filters.from));
    if (filters.to) predicates.push(lte(schema.shifts.clockInAt, filters.to));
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

  // Re-raises Postgres unique violations (23505) as a friendly 409 Conflict,
  // otherwise rethrows the original error untouched. Mirrors
  // CatalogService.throwConflictIfUnique exactly.
  private throwConflictIfUnique(err: any, message: string): never {
    if (hasPgErrorCode(err, PG_UNIQUE_VIOLATION)) {
      throw new ConflictException(message);
    }
    throw err;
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
