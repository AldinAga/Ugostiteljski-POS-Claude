import { ConflictException, Inject, Injectable, NotFoundException } from '@nestjs/common';
import { and, desc, eq } from 'drizzle-orm';
import * as schema from '../../database/schema';

/**
 * The gap between the price a till sold at while offline and the catalog price the cloud keeps
 * (owner decision "nova cena"). The row is written by gateway sync; this service only lists it and
 * lets a manager write it off. Nothing here settles money or touches a fiscal document.
 */
@Injectable()
export class PriceDifferenceService {
  constructor(@Inject('DRIZZLE_DB') private readonly db: any) {}

  list(tenantId: string, status?: 'open' | 'written_off', orderId?: string) {
    const where = [eq(schema.orderPriceDifferences.tenantId, tenantId)];
    if (status) where.push(eq(schema.orderPriceDifferences.status, status));
    if (orderId) where.push(eq(schema.orderPriceDifferences.orderId, orderId));
    return this.db
      .select()
      .from(schema.orderPriceDifferences)
      .where(and(...where))
      .orderBy(desc(schema.orderPriceDifferences.createdAt))
      .limit(200);
  }

  /**
   * Only a positive gap (the guest paid less than the bill now says) can be written off. A
   * negative one means the guest overpaid; that is a refund question nobody has decided, so it
   * stays open and answers 409 instead of being closed by accident.
   * The UPDATE is the guard: it is conditional on the row still being open.
   */
  async writeOff(id: string, tenantId: string, employeeId: string, note: string) {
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
    if (row.differenceMinor <= 0) {
      throw new ConflictException(
        'Gost je platio više nego što račun sada kaže; to nije otpis nego povraćaj, i nije odlučeno.'
      );
    }
    const [done] = await this.db
      .update(schema.orderPriceDifferences)
      .set({
        status: 'written_off',
        resolvedBy: employeeId,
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
    return done;
  }
}
