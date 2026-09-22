import { Inject, Injectable } from '@nestjs/common';
import * as schema from '../../database/schema';
import { and, eq, gt, gte, isNotNull, lt, lte, sql } from 'drizzle-orm';
import { ShiftService } from './shift.service';

export interface LaborSummaryFilters {
  tenantId: string;
  from: Date;
  to: Date;
  locationId?: string;
  employeeId?: string;
}

export interface LaborSummaryRow {
  employeeId: string;
  employeeName: string;
  shiftsCount: number;
  workedMinutes: number;
  /** Only counted for shifts linked to a roster entry — a walk-in shift with
   *  no schedule has no "on time" to compare against. */
  scheduledShiftsCount: number;
  lateMinutes: number;
  overtimeMinutes: number;
  /** null when the employee has no hourlyRateMinor on file. Never coerced to
   *  0 -- an unknown wage must not read as free labor. */
  laborCostMinor: number | null;
}

export interface LaborSummaryResponse {
  rows: LaborSummaryRow[];
  coverage: {
    employeesWithKnownRate: number;
    employeesWithUnknownRate: number;
  };
}

/**
 * Shift <-> cash-session correlation, read-only and reporting-only. Kept out
 * of ShiftService and never referenced by PaymentService, per
 * docs/superpowers/plans/2026-09-14-c2-shifts.md, Open Question 3: a shift
 * and a cash session have NO foreign key between them — the relationship is
 * answered by a query (shared tenant_id + location_id + overlapping time
 * range), not a column, so the core clock-in/out path has no dependency on
 * the payments module.
 */
@Injectable()
export class ShiftReportingService {
  constructor(
    @Inject('DRIZZLE_DB') private db: any,
    private readonly shiftService: ShiftService
  ) {}

  /**
   * Cash sessions at the same location whose open/close window overlaps the
   * shift's clock-in/out window. Standard interval-overlap predicate:
   *   session.opened_at < COALESCE(shift.clock_out_at, now())
   *   AND COALESCE(session.closed_at, now()) > shift.clock_in_at
   * `ensureShift` (tenant-scoped) both authorizes the lookup and supplies
   * `locationId`/`clockInAt`/`clockOutAt` for the join, so a shift id from
   * another tenant 404s before any cash_sessions row is ever touched.
   */
  async findOverlappingCashSessions(shiftId: string, tenantId: string) {
    const shift = await this.shiftService.ensureShift(shiftId, tenantId);
    const shiftClockOut = shift.clockOutAt ?? new Date();

    return this.db
      .select()
      .from(schema.cashSessions)
      .where(
        and(
          eq(schema.cashSessions.tenantId, tenantId),
          eq(schema.cashSessions.locationId, shift.locationId),
          lt(schema.cashSessions.openedAt, shiftClockOut),
          gt(sql`COALESCE(${schema.cashSessions.closedAt}, now())`, shift.clockInAt)
        )
      );
  }

  /**
   * Per-employee hours, lateness, overtime and labor cost over a date range.
   *
   * Only CLOSED shifts are counted (`clockOutAt IS NOT NULL`) — an open shift
   * has no worked-minutes figure yet, and including a running total would
   * make the report change underneath a manager mid-read for no visible
   * reason. Lateness/overtime are computed only for shifts linked to a
   * roster entry; a walk-in shift with no schedule has nothing to compare
   * against and is counted in `shiftsCount` but not `scheduledShiftsCount`.
   */
  async laborSummary(filters: LaborSummaryFilters): Promise<LaborSummaryResponse> {
    const rows = await this.db
      .select({
        employeeId: schema.shifts.employeeId,
        firstName: schema.employees.firstName,
        lastName: schema.employees.lastName,
        hourlyRateMinor: schema.employees.hourlyRateMinor,
        clockInAt: schema.shifts.clockInAt,
        clockOutAt: schema.shifts.clockOutAt,
        scheduledStart: schema.shiftRosterEntries.scheduledStart,
        scheduledEnd: schema.shiftRosterEntries.scheduledEnd,
      })
      .from(schema.shifts)
      .innerJoin(schema.employees, eq(schema.shifts.employeeId, schema.employees.id))
      .leftJoin(
        schema.shiftRosterEntries,
        eq(schema.shifts.rosterEntryId, schema.shiftRosterEntries.id)
      )
      .where(
        and(
          eq(schema.shifts.tenantId, filters.tenantId),
          isNotNull(schema.shifts.clockOutAt),
          gte(schema.shifts.clockInAt, filters.from),
          lte(schema.shifts.clockInAt, filters.to),
          filters.locationId ? eq(schema.shifts.locationId, filters.locationId) : undefined,
          filters.employeeId ? eq(schema.shifts.employeeId, filters.employeeId) : undefined
        )
      );

    const byEmployee = new Map<string, LaborSummaryRow>();

    for (const row of rows as any[]) {
      const clockInAt: Date = row.clockInAt;
      const clockOutAt: Date = row.clockOutAt;
      const workedMinutes = Math.max(0, (clockOutAt.getTime() - clockInAt.getTime()) / 60000);

      let lateMinutes = 0;
      let overtimeMinutes = 0;
      const hasSchedule = row.scheduledStart != null && row.scheduledEnd != null;
      if (hasSchedule) {
        const scheduledStart: Date = row.scheduledStart;
        const scheduledEnd: Date = row.scheduledEnd;
        const scheduledMinutes = Math.max(
          0,
          (scheduledEnd.getTime() - scheduledStart.getTime()) / 60000
        );
        lateMinutes = Math.max(0, (clockInAt.getTime() - scheduledStart.getTime()) / 60000);
        overtimeMinutes = Math.max(0, workedMinutes - scheduledMinutes);
      }

      const laborCostMinor =
        row.hourlyRateMinor != null ? Math.round((workedMinutes / 60) * row.hourlyRateMinor) : null;

      const existing = byEmployee.get(row.employeeId);
      if (!existing) {
        byEmployee.set(row.employeeId, {
          employeeId: row.employeeId,
          employeeName: [row.firstName, row.lastName].filter(Boolean).join(' ') || row.employeeId,
          shiftsCount: 1,
          workedMinutes,
          scheduledShiftsCount: hasSchedule ? 1 : 0,
          lateMinutes,
          overtimeMinutes,
          laborCostMinor,
        });
        continue;
      }

      existing.shiftsCount += 1;
      existing.workedMinutes += workedMinutes;
      existing.scheduledShiftsCount += hasSchedule ? 1 : 0;
      existing.lateMinutes += lateMinutes;
      existing.overtimeMinutes += overtimeMinutes;
      if (laborCostMinor !== null) {
        existing.laborCostMinor = (existing.laborCostMinor ?? 0) + laborCostMinor;
      }
    }

    const resultRows = Array.from(byEmployee.values());
    return {
      rows: resultRows,
      coverage: {
        employeesWithKnownRate: resultRows.filter((r) => r.laborCostMinor !== null).length,
        employeesWithUnknownRate: resultRows.filter((r) => r.laborCostMinor === null).length,
      },
    };
  }
}
