import { ConflictException } from '@nestjs/common';
import { and, asc, eq, inArray, isNotNull, isNull, notInArray, sql } from 'drizzle-orm';
import * as schema from '../../database/schema';

export interface ItemBalance {
  orderItemId: string;
  /** What this line is worth now: what was charged to it plus what it may still take. */
  lineTotalMinor: number;
  allocatedMinor: number;
  remainingMinor: number;
}

/**
 * What every line is worth, given that the bill as a whole is worth `targetMinor` and some lines
 * already took `allocatedMinor` (captured payments). Pure.
 *
 * The target is spread over the lines in proportion to their own totals (largest remainder, ties
 * by id), so an order-level discount, or a surcharge, is shared by the lines instead of being left
 * for whoever pays last. A line that was already charged MORE than its proportional share (it was
 * paid in full before the discount landed) is settled at what it was charged and takes no part in
 * the spread; the others then carry the whole difference. That is what keeps "comp the rest"
 * working after one line is paid, and it is stable: paying a line exactly what it still owes
 * changes nobody's share. The result adds up to `targetMinor` unless the settled lines alone
 * already exceed it. BigInt: target * line overflows a double well within integer-minor range.
 */
export function effectiveLineTotals(
  lines: Array<{ id: string; lineTotalMinor: number; allocatedMinor: number }>,
  targetMinor: number
): Map<string, number> {
  const out = new Map<string, number>();
  const target = Math.max(0, targetMinor);
  let free = lines.filter((l) => l.lineTotalMinor > 0);
  const settled = lines.filter((l) => l.lineTotalMinor <= 0);
  for (;;) {
    const settledSum = settled.reduce((s, l) => s + l.allocatedMinor, 0);
    const x = BigInt(Math.max(0, target - settledSum));
    const weight = BigInt(free.reduce((s, l) => s + l.lineTotalMinor, 0));
    if (!free.length || weight === 0n) break;
    // charged > proportional share, compared without rounding: p * W > X * L
    const over = free.filter(
      (l) => BigInt(l.allocatedMinor) * weight > x * BigInt(l.lineTotalMinor)
    );
    if (!over.length) break;
    settled.push(...over);
    free = free.filter((l) => !over.includes(l));
  }
  for (const l of settled) out.set(l.id, l.allocatedMinor);

  const x = BigInt(Math.max(0, target - settled.reduce((s, l) => s + l.allocatedMinor, 0)));
  const weight = BigInt(free.reduce((s, l) => s + l.lineTotalMinor, 0));
  const parts = free.map((l) => {
    const num = x * BigInt(l.lineTotalMinor);
    return weight === 0n
      ? { id: l.id, floor: 0n, rem: 0n }
      : { id: l.id, floor: num / weight, rem: num % weight };
  });
  let left = weight === 0n ? 0n : x - parts.reduce((s, p) => s + p.floor, 0n);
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
 * Per-line balances of one order, tenant-scoped. Allocations count only from CAPTURED payments (a
 * voided payment frees its lines by itself) and only rows that name a line.
 *
 * What the lines may share is the bill's own worth minus what was paid WITHOUT naming a line:
 *  - the base is the smaller of the order total and the sum of the lines, so a tip (which
 *    recalculateTotals adds to total_minor) is never spread over the lines;
 *  - a whole-amount payment (seed, demo, old sync, "pay the rest") lowers it by its amount, so the
 *    sum of what lines may still take never exceeds what the bill still owes.
 * Returns null when the order does not exist under this tenant.
 */
export async function loadItemBalances(
  db: any,
  args: { orderId: string; tenantId: string }
): Promise<ItemBalance[] | null> {
  const { orderId, tenantId } = args;
  const [order] = await db
    .select({ totalMinor: schema.orders.totalMinor, paidMinor: schema.orders.paidMinor })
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
      sum: sql<string>`COALESCE(SUM(${schema.paymentAllocations.amountMinor}), 0)::bigint`,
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
  const onLines = [...byItem.values()].reduce((s, v) => s + v, 0);

  const lines = items.map((i: any) => ({
    id: i.id as string,
    lineTotalMinor: i.lineTotalMinor as number,
    allocatedMinor: byItem.get(i.id) ?? 0,
  }));
  const linesSum = lines.reduce((s: number, l: any) => s + l.lineTotalMinor, 0);
  const wholeAmountPaid = Math.max(0, order.paidMinor - onLines);
  const base = Math.max(0, Math.min(order.totalMinor, linesSum) - wholeAmountPaid);

  const effective = effectiveLineTotals(lines, base);
  return lines.map((l: any) => {
    const lineTotalMinor = effective.get(l.id) ?? l.allocatedMinor;
    return {
      orderItemId: l.id,
      lineTotalMinor,
      allocatedMinor: l.allocatedMinor,
      remainingMinor: Math.max(0, lineTotalMinor - l.allocatedMinor),
    };
  });
}

/** Captured allocations naming a line of this order (all lines, or just `orderItemIds`). */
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
  if (args.orderItemIds) {
    preds.push(inArray(schema.paymentAllocations.orderItemId, args.orderItemIds));
  }
  const [row] = await db
    .select({
      sum: sql<string>`COALESCE(SUM(${schema.paymentAllocations.amountMinor}), 0)::bigint`,
    })
    .from(schema.paymentAllocations)
    .innerJoin(schema.payments, eq(schema.payments.id, schema.paymentAllocations.paymentId))
    .where(and(...preds));
  return Number(row?.sum ?? 0);
}

/**
 * Lowering a line (quantity) below what was already charged to it is refused. Only the change
 * that takes the line from covered to uncovered is: a line an offline payment already
 * overshot (sync never refuses money) does not block every later edit of the bill. Call after the
 * order row is claimed, so no payer can slip an allocation in between.
 */
export async function assertLineStaysCovered(
  db: any,
  args: {
    orderId: string;
    tenantId: string;
    orderItemId: string;
    oldLineTotalMinor: number;
    newLineTotalMinor: number;
  }
): Promise<void> {
  if (args.newLineTotalMinor >= args.oldLineTotalMinor) return;
  const charged = await itemAllocatedMinor(db, { ...args, orderItemIds: [args.orderItemId] });
  if (charged > 0 && args.oldLineTotalMinor >= charged && args.newLineTotalMinor < charged) {
    throw new ConflictException(
      'Izmena bi spustila vrednost stavke ispod već plaćenog iznosa — poništite uplatu stavke prvo'
    );
  }
}
