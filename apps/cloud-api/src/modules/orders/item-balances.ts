import { ConflictException } from '@nestjs/common';
import { and, asc, eq, inArray, isNotNull, isNull, notInArray, sql } from 'drizzle-orm';
import * as schema from '../../database/schema';

export interface ItemBalance {
  orderItemId: string;
  /** The line's share of the bill: what split-by-items may charge for it (see effectiveLineTotals). */
  lineTotalMinor: number;
  allocatedMinor: number;
  remainingMinor: number;
}

/**
 * Spreads the bill's total over its lines in proportion to their own totals (largest remainder,
 * ties by id), so the effective amounts add up to `orderTotalMinor` EXACTLY. Whatever sits between
 * the sum of the lines and the bill total (an order-level discount lowers it, a surcharge raises
 * it) is thereby shared by the lines instead of being left for whoever pays last, and the lines
 * can never be allocated more than the bill is worth. With no difference every line keeps its
 * own total. BigInt: total * line overflows a double well within integer-minor range.
 */
export function effectiveLineTotals(
  lines: Array<{ id: string; lineTotalMinor: number }>,
  orderTotalMinor: number
): Map<string, number> {
  const out = new Map<string, number>();
  const sum = lines.reduce((s, l) => s + l.lineTotalMinor, 0);
  if (sum <= 0) {
    for (const l of lines) out.set(l.id, 0);
    return out;
  }
  const total = BigInt(Math.max(0, orderTotalMinor));
  const bigSum = BigInt(sum);
  const parts = lines.map((l) => {
    const num = total * BigInt(l.lineTotalMinor);
    return { id: l.id, floor: num / bigSum, rem: num % bigSum };
  });
  let left = total - parts.reduce((s, p) => s + p.floor, 0n);
  const order = [...parts].sort((a, b) =>
    a.rem === b.rem ? (a.id < b.id ? -1 : 1) : a.rem > b.rem ? -1 : 1
  );
  for (const p of order) {
    out.set(p.id, Number(p.floor) + (left > 0n ? 1 : 0));
    if (left > 0n) left -= 1n;
  }
  return out;
}

/**
 * Per-line balances of one order, tenant-scoped. The remaining amount comes ONLY from allocations
 * of CAPTURED payments (a voided payment frees its lines by itself) and only from rows that name
 * the line; a plain full-amount payment (no allocations) takes nothing from any line.
 * Returns null when the order does not exist under this tenant.
 */
export async function loadItemBalances(
  db: any,
  args: { orderId: string; tenantId: string }
): Promise<ItemBalance[] | null> {
  const { orderId, tenantId } = args;
  const [order] = await db
    .select({ totalMinor: schema.orders.totalMinor })
    .from(schema.orders)
    .where(and(eq(schema.orders.id, orderId), eq(schema.orders.tenantId, tenantId)))
    .limit(1);
  if (!order) return null;

  // Same filter as OrderService.recalculateTotals: these are the lines the bill total is made of.
  const items = await db
    .select({ id: schema.orderItems.id, lineTotalMinor: schema.orderItems.lineTotalMinor })
    .from(schema.orderItems)
    .where(
      and(
        eq(schema.orderItems.orderId, orderId),
        isNull(schema.orderItems.voidedAt),
        notInArray(schema.orderItems.status, ['voided', 'cancelled'])
      )
    )
    .orderBy(asc(schema.orderItems.displayOrder), asc(schema.orderItems.id));

  const allocated = await db
    .select({
      orderItemId: schema.paymentAllocations.orderItemId,
      sum: sql<number>`COALESCE(SUM(${schema.paymentAllocations.amountMinor}), 0)::int`,
    })
    .from(schema.paymentAllocations)
    .innerJoin(schema.payments, eq(schema.payments.id, schema.paymentAllocations.paymentId))
    .where(
      and(
        eq(schema.paymentAllocations.tenantId, tenantId),
        eq(schema.paymentAllocations.orderId, orderId),
        isNotNull(schema.paymentAllocations.orderItemId),
        eq(schema.payments.tenantId, tenantId),
        eq(schema.payments.status, 'captured')
      )
    )
    .groupBy(schema.paymentAllocations.orderItemId);
  const byItem = new Map<string, number>(
    allocated.map((r: any) => [r.orderItemId as string, Number(r.sum)])
  );

  const effective = effectiveLineTotals(items, order.totalMinor);
  return items.map((i: any) => {
    const lineTotalMinor = effective.get(i.id) ?? 0;
    const allocatedMinor = byItem.get(i.id) ?? 0;
    return {
      orderItemId: i.id,
      lineTotalMinor,
      allocatedMinor,
      remainingMinor: lineTotalMinor - allocatedMinor,
    };
  });
}

/** Captured allocations that name a line of this order: the cheap "does split-by-items apply" probe. */
export async function itemAllocatedMinor(
  db: any,
  args: { orderId: string; tenantId: string; orderItemIds?: string[] }
): Promise<number> {
  const preds = [
    eq(schema.paymentAllocations.tenantId, args.tenantId),
    eq(schema.paymentAllocations.orderId, args.orderId),
    isNotNull(schema.paymentAllocations.orderItemId),
    eq(schema.payments.tenantId, args.tenantId),
    eq(schema.payments.status, 'captured'),
  ];
  if (args.orderItemIds)
    preds.push(inArray(schema.paymentAllocations.orderItemId, args.orderItemIds));
  const [row] = await db
    .select({ sum: sql<number>`COALESCE(SUM(${schema.paymentAllocations.amountMinor}), 0)::int` })
    .from(schema.paymentAllocations)
    .innerJoin(schema.payments, eq(schema.payments.id, schema.paymentAllocations.paymentId))
    .where(and(...preds));
  return Number(row?.sum ?? 0);
}

/**
 * Called inside the transaction of anything that changes a bill's lines or total AFTER the order
 * row was claimed (discount, line quantity, new line): when part of a line is already paid, the
 * change must not leave the line worth less than what was charged against it. A bill with no
 * line allocations costs one cheap query and is never refused here.
 */
export async function assertNoItemOverAllocated(
  db: any,
  args: { orderId: string; tenantId: string }
): Promise<void> {
  if ((await itemAllocatedMinor(db, args)) === 0) return;
  const balances = await loadItemBalances(db, args);
  if (balances?.some((b) => b.remainingMinor < 0)) {
    throw new ConflictException(
      'Izmena bi spustila vrednost stavke ispod već plaćenog iznosa — poništite uplatu stavke prvo'
    );
  }
}
