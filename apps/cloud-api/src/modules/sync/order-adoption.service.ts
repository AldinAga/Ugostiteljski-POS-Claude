import {
  BadRequestException,
  ConflictException,
  Inject,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { and, asc, eq, inArray, isNotNull, isNull, or, sql } from 'drizzle-orm';
import * as schema from '../../database/schema';
import { orderIsOpen } from '../orders/close-order';

export { GUEST_ORDER_ADOPTED_MESSAGE } from '../orders/order-adoption.constants';

/**
 * Payment statuses whose money the guest has handed over and the venue still holds.
 * partially_refunded counts at its net amount (amount minus what was given back).
 */
const HELD_PAYMENT_STATUSES = ['captured', 'partially_refunded'] as const;

/** The cloud's own facts about an order, as a Site Gateway mirrors them. */
export interface OrderSnapshot {
  id: string;
  status: string;
  locationId: string;
  tableId: string | null;
  areaId: string | null;
  currency: string;
  businessDate: string | null;
  totalMinor: number;
  paidMinor: number;
  adoptedByDeviceId: string | null;
  /** Opaque; handed back on the claim so it only lands on exactly what was validated. */
  version: string;
  items: Array<{
    id: string;
    productId: string | null;
    productName: string;
    quantity: number;
    unitPriceMinor: number;
    lineTotalMinor: number;
    status: string;
    note: string | null;
    modifiers: Array<{
      modifierId: string | null;
      name: string;
      priceDeltaMinor: number;
      quantity: number;
    }>;
  }>;
  payments: Array<{
    id: string;
    methodType: string;
    status: string;
    amountMinor: number;
    /** Lines this payment paid (split by item), so the till does not charge them again. */
    allocations: Array<{ orderItemId: string; amountMinor: number }>;
  }>;
}

/**
 * Lets a Site Gateway take over ("adopt") a bill opened in the cloud by a QR guest, and confirm
 * a bill it holds is still open here.
 *
 * Both are device-authenticated (SyncDeviceAuthGuard): tenant AND location come from the
 * authenticated device row, never from the request, and an order outside them is a 404 -- not
 * a 403 -- so the endpoint is no existence oracle. The gateway reads the snapshot itself over
 * this channel; the till never supplies money facts (review C1).
 */
@Injectable()
export class OrderAdoptionService {
  constructor(@Inject('DRIZZLE_DB') private readonly db: any) {}

  /** Read-only: the order as the cloud has it (R-C: the gateway confirms a local bill). */
  async getSnapshot(scope: DeviceScope, orderId: string): Promise<OrderSnapshot> {
    return this.db.transaction(async (tx: any) => {
      const order = await this.findScoped(tx, scope, orderId);
      if (!order) throw new NotFoundException('Narudžba nije pronađena');
      return this.buildSnapshot(tx, order);
    });
  }

  /**
   * Claims the order for this device and returns its snapshot, in one transaction. The UPDATE
   * is the claim (house rule: claim, don't check-then-write): it only lands on an order of this
   * device's tenant and location that is still open, not adopted by ANOTHER device, at the table
   * the gateway named, and still at the exact `version` the gateway validated (review N1: the
   * gateway reads and validates the snapshot first, so nothing it would refuse is ever claimed,
   * and anything that changed in between makes the claim miss instead of landing on an order the
   * gateway never checked). Re-adopting by the same device is allowed (a retry after a lost
   * response). From the moment this commits, OrderService refuses the guest's own writes.
   */
  async adoptForDevice(
    scope: DeviceScope,
    orderId: string,
    expected: { tableId: string; version: string }
  ): Promise<OrderSnapshot> {
    const version = parseVersion(expected.version);
    return this.db.transaction(async (tx: any) => {
      // Same lock a QR guest's new-bill create takes (OrderService.assertGuestTableNotAdopted):
      // either the guest's new bill commits first (and stays its own, visible cloud bill) or it
      // waits and is refused once this adoption commits.
      const [target] = await tx
        .select({ tableId: schema.orders.tableId })
        .from(schema.orders)
        .where(and(eq(schema.orders.id, orderId), eq(schema.orders.tenantId, scope.tenantId)))
        .limit(1);
      if (target?.tableId) {
        await tx
          .select({ id: schema.tables.id })
          .from(schema.tables)
          .where(eq(schema.tables.id, target.tableId))
          .for('update');
      }
      const [claimed] = await tx
        .update(schema.orders)
        .set({ adoptedByDeviceId: scope.deviceId, adoptedAt: new Date(), updatedAt: new Date() })
        .where(
          and(
            eq(schema.orders.id, orderId),
            eq(schema.orders.tenantId, scope.tenantId),
            eq(schema.orders.locationId, scope.locationId),
            eq(schema.orders.tableId, expected.tableId),
            eq(schema.orders.revision, version.revision),
            sql`date_trunc('milliseconds', ${schema.orders.updatedAt}) = ${version.updatedAt}`,
            orderIsOpen(),
            or(
              isNull(schema.orders.adoptedByDeviceId),
              eq(schema.orders.adoptedByDeviceId, scope.deviceId)
            )
          )
        )
        .returning();
      if (claimed) return this.buildSnapshot(tx, claimed);

      const current = await this.findScoped(tx, scope, orderId);
      if (!current) throw new NotFoundException('Narudžba nije pronađena');
      if (['closed', 'voided', 'cancelled'].includes(current.status)) {
        throw new ConflictException({
          message: 'Narudžba više nije otvorena',
          code: 'ORDER_NOT_OPEN',
        });
      }
      if (current.adoptedByDeviceId && current.adoptedByDeviceId !== scope.deviceId) {
        throw new ConflictException({
          message: 'Narudžbu je već preuzela druga kasa',
          code: 'ORDER_ADOPTED_ELSEWHERE',
        });
      }
      if (current.tableId !== expected.tableId) {
        throw new ConflictException({
          message: 'Narudžba pripada drugom stolu',
          code: 'ORDER_TABLE_MISMATCH',
        });
      }
      // Changed since the gateway read it: it re-reads and re-validates.
      throw new ConflictException({
        message: 'Narudžba se u međuvremenu promenila',
        code: 'ORDER_CHANGED',
      });
    });
  }

  /**
   * Undoes this device's claim (review N1): the gateway calls it when anything fails after a
   * claim landed (storing the mirror locally, a re-validation), so a refused adoption never
   * leaves the order locked for the guest and unreachable for the till. Only the claiming device
   * can release; anyone else's call changes nothing (and reads as 404, like a foreign order).
   */
  async releaseForDevice(scope: DeviceScope, orderId: string): Promise<{ released: boolean }> {
    const released = await this.db
      .update(schema.orders)
      .set({ adoptedByDeviceId: null, adoptedAt: null, updatedAt: new Date() })
      .where(
        and(
          eq(schema.orders.id, orderId),
          eq(schema.orders.tenantId, scope.tenantId),
          eq(schema.orders.locationId, scope.locationId),
          eq(schema.orders.adoptedByDeviceId, scope.deviceId)
        )
      )
      .returning({ id: schema.orders.id });
    if (released.length === 0) throw new NotFoundException('Narudžba nije pronađena');
    return { released: true };
  }

  private async findScoped(tx: any, scope: DeviceScope, orderId: string) {
    const [order] = await tx
      .select()
      .from(schema.orders)
      .where(
        and(
          eq(schema.orders.id, orderId),
          eq(schema.orders.tenantId, scope.tenantId),
          eq(schema.orders.locationId, scope.locationId)
        )
      )
      .limit(1);
    return order ?? null;
  }

  private async buildSnapshot(tx: any, order: any): Promise<OrderSnapshot> {
    const items = await tx
      .select()
      .from(schema.orderItems)
      .where(eq(schema.orderItems.orderId, order.id))
      .orderBy(asc(schema.orderItems.displayOrder), asc(schema.orderItems.createdAt));
    const itemIds = items.map((i: any) => i.id);
    const modifiers = itemIds.length
      ? await tx
          .select()
          .from(schema.orderItemModifiers)
          .where(inArray(schema.orderItemModifiers.orderItemId, itemIds))
      : [];
    // Every held payment, unpaged: a truncated list would understate what the guest paid
    // (review M4).
    const payments = await tx
      .select()
      .from(schema.payments)
      .where(
        and(
          eq(schema.payments.orderId, order.id),
          eq(schema.payments.tenantId, order.tenantId),
          inArray(schema.payments.status, [...HELD_PAYMENT_STATUSES])
        )
      )
      .orderBy(asc(schema.payments.createdAt));
    // Only CAPTURED payments name lines, as in loadItemBalances: a refunded or partly refunded
    // payment must not keep a line marked as paid on the till.
    const paymentIds = payments.filter((p: any) => p.status === 'captured').map((p: any) => p.id);
    const allocationRows = paymentIds.length
      ? await tx
          .select({
            paymentId: schema.paymentAllocations.paymentId,
            orderItemId: schema.paymentAllocations.orderItemId,
            amountMinor: schema.paymentAllocations.amountMinor,
          })
          .from(schema.paymentAllocations)
          .where(
            and(
              eq(schema.paymentAllocations.tenantId, order.tenantId),
              eq(schema.paymentAllocations.orderId, order.id),
              inArray(schema.paymentAllocations.paymentId, paymentIds),
              isNotNull(schema.paymentAllocations.orderItemId)
            )
          )
      : [];

    return {
      id: order.id,
      status: order.status,
      locationId: order.locationId,
      tableId: order.tableId ?? null,
      areaId: order.areaId ?? null,
      currency: order.currency,
      businessDate: order.businessDate ?? null,
      totalMinor: order.totalMinor,
      paidMinor: order.paidMinor,
      adoptedByDeviceId: order.adoptedByDeviceId ?? null,
      version: formatVersion(order),
      items: items.map((item: any) => ({
        id: item.id,
        productId: item.productId ?? null,
        productName: item.productName,
        quantity: item.quantity,
        unitPriceMinor: item.unitPriceMinor,
        lineTotalMinor: item.lineTotalMinor,
        status: item.status,
        note: item.note ?? null,
        modifiers: modifiers
          .filter((m: any) => m.orderItemId === item.id)
          .map((m: any) => ({
            modifierId: m.modifierId ?? null,
            name: m.name,
            priceDeltaMinor: m.priceDeltaMinor,
            quantity: m.quantity,
          })),
      })),
      payments: payments.map((p: any) => ({
        id: p.id,
        methodType: p.methodType,
        status: p.status,
        amountMinor: netHeldAmount(p),
        allocations: sumByLine(allocationRows.filter((a: any) => a.paymentId === p.id)),
      })),
    };
  }
}

/** One entry per line: a payment may hold several rows for the same line, the till needs the sum. */
function sumByLine(
  rows: Array<{ orderItemId: string; amountMinor: number }>
): Array<{ orderItemId: string; amountMinor: number }> {
  const byLine = new Map<string, number>();
  for (const r of rows) byLine.set(r.orderItemId, (byLine.get(r.orderItemId) ?? 0) + r.amountMinor);
  return [...byLine].map(([orderItemId, amountMinor]) => ({ orderItemId, amountMinor }));
}

/**
 * The snapshot's version: the order's revision plus its updated_at to the millisecond. Opaque to
 * the gateway, which hands it back on the claim. Any write to the order moves updated_at.
 */
function formatVersion(order: { revision: number; updatedAt: Date | string }): string {
  return `${order.revision}@${new Date(order.updatedAt).toISOString()}`;
}

function parseVersion(version: string): { revision: number; updatedAt: Date } {
  const match = /^(\d+)@(.+)$/.exec(version ?? '');
  const updatedAt = match ? new Date(match[2]) : new Date(NaN);
  if (!match || Number.isNaN(updatedAt.getTime())) {
    throw new BadRequestException('Neispravna verzija narudžbe');
  }
  return { revision: Number(match[1]), updatedAt };
}

export interface DeviceScope {
  tenantId: string;
  locationId: string;
  deviceId: string;
}

/**
 * What the venue still holds of a payment. Nothing in the API writes partial refunds today, so
 * a partially_refunded row carries its refunded part in metadata.refundedMinor when it does;
 * without that figure the full amount is the only honest number available.
 */
function netHeldAmount(payment: {
  status: string;
  amountMinor: number;
  metadata?: unknown;
}): number {
  if (payment.status !== 'partially_refunded') return payment.amountMinor;
  const refunded = Number((payment.metadata as { refundedMinor?: unknown })?.refundedMinor ?? 0);
  return Number.isInteger(refunded) && refunded > 0
    ? Math.max(0, payment.amountMinor - refunded)
    : payment.amountMinor;
}
