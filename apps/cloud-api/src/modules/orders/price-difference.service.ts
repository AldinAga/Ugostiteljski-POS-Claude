import {
  ConflictException,
  ForbiddenException,
  HttpException,
  Inject,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { and, desc, eq, inArray, ne, sql } from 'drizzle-orm';
import * as schema from '../../database/schema';
import { EmployeeService } from '../auth/employee.service';
import { PinAttemptLimiter } from '../auth/pin-attempt-limiter';
import { RbacService } from '../auth/rbac.service';
import { OrderService } from './order.service';

export const WRITE_OFF_PERMISSION = 'orders.force_close';

/**
 * The gap between the price a till sold at while offline and the catalog price the cloud keeps
 * (owner decision "nova cena"). The row is written by gateway sync; this service lists it and
 * lets a supervisor write it off. A write-off is money, so it needs the PIN of a person who holds
 * the permission, verified here on the server, not only the caller's session.
 */
@Injectable()
export class PriceDifferenceService {
  // One failure budget per tenant+caller; in-process by design (same as the terminal PIN limiter).
  private readonly limiter = new PinAttemptLimiter();

  constructor(
    @Inject('DRIZZLE_DB') private readonly db: any,
    private readonly employees: EmployeeService,
    private readonly rbac: RbacService,
    private readonly orders: OrderService
  ) {}

  /** Locations the caller may see: null = all (no location limit on the employee). */
  private async allowedLocations(tenantId: string, employeeId: string): Promise<string[] | null> {
    const [e] = await this.db
      .select({ locationId: schema.employees.locationId })
      .from(schema.employees)
      .where(and(eq(schema.employees.id, employeeId), eq(schema.employees.tenantId, tenantId)))
      .limit(1);
    return e?.locationId ? [e.locationId] : null;
  }

  async list(
    tenantId: string,
    employeeId: string,
    status?: 'open' | 'written_off',
    orderId?: string
  ) {
    const where = [eq(schema.orderPriceDifferences.tenantId, tenantId)];
    if (status) where.push(eq(schema.orderPriceDifferences.status, status));
    if (orderId) where.push(eq(schema.orderPriceDifferences.orderId, orderId));
    const locs = await this.allowedLocations(tenantId, employeeId);
    if (locs) {
      where.push(
        sql`${schema.orderPriceDifferences.orderId} in (select id from orders where tenant_id = ${tenantId} and location_id in (${sql.join(
          locs.map((l) => sql`${l}`),
          sql`, `
        )}))`
      );
    }
    return this.db
      .select()
      .from(schema.orderPriceDifferences)
      .where(and(...where))
      .orderBy(desc(schema.orderPriceDifferences.createdAt))
      .limit(200);
  }

  private async verifySupervisor(tenantId: string, callerId: string, pin: string) {
    const key = `pd:${tenantId}:${callerId}`;
    const claim = this.limiter.claim(key);
    if (!claim.allowed) {
      throw new HttpException(
        { code: 'PIN_LOCKED', message: 'Previše pogrešnih PIN-ova. Pokušajte kasnije.' },
        429
      );
    }
    const supervisor = await this.employees.findByPin(tenantId, pin);
    const ok =
      !!supervisor?.pinLookup &&
      (await this.rbac.canAccess(tenantId, supervisor.id, WRITE_OFF_PERMISSION));
    if (!ok) throw new ForbiddenException('PIN nije važeći ili nema pravo otpisa.');
    claim.succeeded();
    return supervisor!;
  }

  /**
   * Only a positive gap can be written off (a negative one is an overpayment, a refund question).
   * The UPDATE is the guard: conditional on the row still being open. When the written-off gap is
   * all that keeps the bill unpaid and nothing else is open, the bill is closed (table freed).
   */
  async writeOff(id: string, tenantId: string, callerId: string, pin: string, note: string) {
    const supervisor = await this.verifySupervisor(tenantId, callerId, pin);
    const [row] = await this.db
      .select()
      .from(schema.orderPriceDifferences)
      .where(
        and(
          eq(schema.orderPriceDifferences.id, id),
          eq(schema.orderPriceDifferences.tenantId, tenantId)
        )
      )
      .limit(1);
    if (!row) throw new NotFoundException('Razlika u ceni nije pronađena.');
    const locs = await this.allowedLocations(tenantId, callerId);
    if (locs) {
      const [o] = await this.db
        .select({ locationId: schema.orders.locationId })
        .from(schema.orders)
        .where(and(eq(schema.orders.id, row.orderId), eq(schema.orders.tenantId, tenantId)))
        .limit(1);
      if (!o || !locs.includes(o.locationId))
        throw new NotFoundException('Razlika u ceni nije pronađena.');
    }
    if (row.differenceMinor <= 0) {
      throw new ConflictException(
        'Gost je platio više nego što račun sada kaže; to nije otpis nego povraćaj, i nije odlučeno.'
      );
    }
    const [done] = await this.db
      .update(schema.orderPriceDifferences)
      .set({
        status: 'written_off',
        resolvedBy: supervisor.id,
        resolvedAt: new Date(),
        resolutionNote: note,
      })
      .where(
        and(
          eq(schema.orderPriceDifferences.id, id),
          eq(schema.orderPriceDifferences.tenantId, tenantId),
          eq(schema.orderPriceDifferences.status, 'open')
        )
      )
      .returning();
    if (!done) throw new ConflictException('Razlika je već rešena.');
    await this.closeBillIfOnlyGapRemains(row.orderId, tenantId, supervisor.id, note);
    return done;
  }

  private async closeBillIfOnlyGapRemains(
    orderId: string,
    tenantId: string,
    employeeId: string,
    note: string
  ) {
    const [order] = await this.db
      .select()
      .from(schema.orders)
      .where(and(eq(schema.orders.id, orderId), eq(schema.orders.tenantId, tenantId)))
      .limit(1);
    if (!order || ['closed', 'voided', 'cancelled'].includes(order.status)) return;
    const diffs = await this.db
      .select()
      .from(schema.orderPriceDifferences)
      .where(
        and(
          eq(schema.orderPriceDifferences.orderId, orderId),
          eq(schema.orderPriceDifferences.tenantId, tenantId)
        )
      );
    if (diffs.some((d: any) => d.status === 'open')) return;
    const writtenOff = diffs
      .filter((d: any) => d.status === 'written_off' && d.differenceMinor > 0)
      .reduce((s: number, d: any) => s + d.differenceMinor, 0);
    const remaining = order.totalMinor - (order.paidMinor ?? 0);
    if (remaining <= 0 || remaining > writtenOff) return;
    await this.orders.closeOrder(orderId, {
      tenantId,
      employeeId,
      forceClose: { reason: `Otpis razlike u ceni: ${note}` },
    });
  }
}
