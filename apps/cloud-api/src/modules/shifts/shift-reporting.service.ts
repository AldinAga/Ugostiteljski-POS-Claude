import { Inject, Injectable } from '@nestjs/common';
import * as schema from '../../database/schema';
import { and, eq, gt, lt, sql } from 'drizzle-orm';
import { ShiftService } from './shift.service';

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
}
