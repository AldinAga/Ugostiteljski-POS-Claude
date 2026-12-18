import { BadRequestException } from '@nestjs/common';
import { and, eq, inArray, sql } from 'drizzle-orm';
import * as schema from '../../database/schema';
import type { InventoryService } from '../inventory/inventory.service';

/**
 * Statuses after which an order takes no more money and no more items. Every
 * claim on an order row (a payment, an add-item, the close itself) is
 * conditional on the order NOT being in one of these, so a cancelled or
 * storno'd bill can never be paid, re-closed or grown.
 */
export function orderIsOpen() {
  return sql`${schema.orders.status} NOT IN ('closed', 'voided', 'cancelled')`;
}

/**
 * Frees a table once a bill on it has ended (closed / voided / cancelled), but only when NO
 * other open bill remains on it (review D1: one table, two bills, closing the first used to show
 * the table free while the second party was still eating). Call it in the same transaction,
 * AFTER the ending bill's own status UPDATE, so the subquery already sees that bill as ended.
 *
 * Two statements, both load-bearing:
 *  1. `SELECT ... FOR UPDATE` on the table row. Without it, two bills of one table closed at
 *     once each see the other still open (its close is uncommitted), both skip the release, and
 *     the table stays occupied with no bill on it -- write skew a single conditional UPDATE
 *     cannot stop, because an UPDATE that matches nothing takes no lock. The lock also waits
 *     out a bill being opened concurrently (OrderService.create marks the table occupied).
 *  2. The release itself, conditional on NOT EXISTS an open bill. Under READ COMMITTED it is a
 *     new statement with a fresh snapshot taken after the lock, so it sees whatever the
 *     transaction we waited on committed.
 *
 * `tables` has no tenant column; it reaches its tenant through area → location. The caller's
 * order row was matched on tenantId, so `locationId` is this tenant's, and a tableId pointing into
 * another tenant's floor plan matches nothing here.
 */
export async function releaseTableIfNoOpenBill(
  tx: any,
  args: { tableId: string; locationId: string; now: Date }
): Promise<boolean> {
  const { tableId, locationId, now } = args;
  const areaIds = (
    await tx
      .select({ id: schema.areas.id })
      .from(schema.areas)
      .where(eq(schema.areas.locationId, locationId))
  ).map((a: { id: string }) => a.id);
  if (!areaIds.length) return false;
  const thisTable = and(eq(schema.tables.id, tableId), inArray(schema.tables.areaId, areaIds));

  await tx.select({ id: schema.tables.id }).from(schema.tables).where(thisTable).for('update');

  const released = await tx
    .update(schema.tables)
    .set({ status: 'available', updatedAt: now })
    .where(
      and(
        thisTable,
        sql`NOT EXISTS (SELECT 1 FROM ${schema.orders} WHERE ${and(eq(schema.orders.tableId, tableId), orderIsOpen())})`
      )
    )
    .returning({ id: schema.tables.id });
  return released.length > 0;
}

/**
 * Closes the order if what has been paid now covers the total, as a claim:
 * `UPDATE ... SET status = 'closed' WHERE open AND paid >= total RETURNING`.
 * Exactly one caller gets the row back, and only that caller frees the table
 * (when no other bill holds it, see releaseTableIfNoOpenBill) and consumes
 * stock — however many payments, discounts or item voids land at once.
 *
 * Called after anything that moves paid or total: a payment, a discount that
 * comps the rest of the bill, an item void that drops the total to what was
 * already paid. Without it those last two left an open order that no payment
 * could ever close (every capture needs amount > 0 and paid + amount <= total).
 *
 * `requirePayment` (default true) keeps an order nobody has paid anything on
 * from closing just because its total fell to 0 (e.g. its last item voided).
 * A discount that comps the whole bill passes false: that is a settled bill.
 */
export async function closeOrderIfFullyPaid(
  tx: any,
  args: {
    orderId: string;
    tenantId: string;
    inventory?: Pick<InventoryService, 'consumeForOrder'>;
    requirePayment?: boolean;
    /**
     * Manager override (orders.force_close, checked and audited by the caller): drops the
     * paid >= total predicate so an unpaid bill can be closed. Stock is still consumed — the goods
     * left the kitchen — and the table is still freed; only the money check is skipped. The
     * reason is part of the type so no caller can override without one; the caller records it.
     */
    force?: { reason: string };
  }
): Promise<Record<string, any> | null> {
  const { orderId, tenantId, inventory, requirePayment = true } = args;
  const force = !!args.force;
  if (args.force && !args.force.reason?.trim()) {
    throw new BadRequestException('Prinudno zatvaranje zahteva razlog');
  }
  const now = new Date();
  const predicates = [
    eq(schema.orders.id, orderId),
    eq(schema.orders.tenantId, tenantId),
    orderIsOpen(),
  ];
  if (!force) {
    predicates.push(sql`${schema.orders.paidMinor} >= ${schema.orders.totalMinor}`);
    if (requirePayment) predicates.push(sql`${schema.orders.paidMinor} > 0`);
  }
  const [closed] = await tx
    .update(schema.orders)
    .set({ status: 'closed', closedAt: now, updatedAt: now })
    .where(and(...predicates))
    .returning();
  if (!closed) return null;

  if (closed.tableId) {
    await releaseTableIfNoOpenBill(tx, {
      tableId: closed.tableId,
      locationId: closed.locationId,
      now,
    });
  }
  // Phase 4 §25 direct POS deduction — inside the SAME transaction as the
  // close, so a rolled-back close never leaves a stock deduction behind. See
  // InventoryService.consumeForOrder's doc comment for why a missing recipe
  // link / warehouse is a silent no-op, not a thrown error.
  await inventory?.consumeForOrder(tx, { tenantId, orderId, locationId: closed.locationId });
  return closed;
}
