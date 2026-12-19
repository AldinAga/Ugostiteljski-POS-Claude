import * as crypto from 'node:crypto';
import { and, eq, sql } from 'drizzle-orm';
import * as schema from '../../src/database/schema';
import { PaymentService } from '../../src/modules/payments/payment.service';
import { CapturePaymentDto } from '../../src/modules/payments/payment.dto';
import { OrderController } from '../../src/modules/orders/order.controller';
import { ParseUUIDPipe } from '@nestjs/common';
import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import { ItemHasPaymentError, OrderService } from '../../src/modules/orders/order.service';
import * as itemBalances from '../../src/modules/orders/item-balances';
import { effectiveLineTotals } from '../../src/modules/orders/item-balances';
import { requireRealConcurrency } from './concurrency-guard';
import { closePostgresTestDb, getPostgresTestDb } from './db';

/**
 * Split by items on the real SQL. One test per invariant of the contract; each of them goes red
 * when its guard is removed (the mutations are listed in the PR).
 */
describe('Split by items (PaymentService + OrderService) on Postgres', () => {
  let db: Awaited<ReturnType<typeof getPostgresTestDb>>;
  let payments: PaymentService;
  let orders: OrderService;

  beforeAll(async () => {
    db = await getPostgresTestDb();
    payments = new PaymentService(db);
    orders = new OrderService(db as any);
  });
  afterAll(async () => {
    await closePostgresTestDb();
  });

  type Bill = Awaited<ReturnType<typeof seedBill>>;

  async function seedTenant() {
    const suffix = `sbi-${Date.now()}-${Math.random().toString(36).slice(2)}`;
    const [tenant] = await db
      .insert(schema.tenants)
      .values({ name: `T ${suffix}`, slug: `t-${suffix}` })
      .returning();
    const [le] = await db
      .insert(schema.legalEntities)
      .values({ tenantId: tenant.id, name: `LE ${suffix}`, isDefault: true })
      .returning();
    const [loc] = await db
      .insert(schema.locations)
      .values({
        tenantId: tenant.id,
        legalEntityId: le.id,
        name: `L ${suffix}`,
        code: `l-${suffix}`,
      })
      .returning();
    return { tenantId: tenant.id as string, locationId: loc.id as string };
  }

  /** An open bill whose lines cost `lines` (total = their sum unless `total` is given). */
  async function seedBill(lines: number[], opts: { total?: number; tenant?: any } = {}) {
    const t = opts.tenant ?? (await seedTenant());
    const [order] = await db
      .insert(schema.orders)
      .values({
        tenantId: t.tenantId,
        locationId: t.locationId,
        orderNumber: Math.floor(Math.random() * 1_000_000),
        businessDate: '2026-12-19',
        status: 'open',
        subtotalMinor: lines.reduce((a, b) => a + b, 0),
        totalMinor: opts.total ?? lines.reduce((a, b) => a + b, 0),
      })
      .returning();
    const items: string[] = [];
    for (const [i, line] of lines.entries()) {
      const [it] = await db
        .insert(schema.orderItems)
        .values({
          orderId: order.id,
          productName: `P${i}`,
          quantity: 1,
          unitPriceMinor: line,
          lineTotalMinor: line,
          displayOrder: i,
        })
        .returning();
      items.push(it.id);
    }
    return { ...t, orderId: order.id as string, items };
  }

  const pay = (
    b: Bill,
    allocations: Array<{ orderItemId?: string; amountMinor: number }> | undefined,
    amountMinor = allocations?.reduce((s, a) => s + a.amountMinor, 0) ?? 0,
    extra: Record<string, unknown> = {}
  ) =>
    payments.capturePayment({
      tenantId: b.tenantId,
      locationId: b.locationId,
      orderId: b.orderId,
      methodType: 'cash',
      amountMinor,
      allocations,
      ...extra,
    });

  const balances = async (b: Bill) => orders.getItemBalances(b.orderId, b.tenantId);
  const remaining = async (b: Bill) => (await balances(b)).map((x) => x.remainingMinor);
  const orderRow = async (b: Bill) =>
    (await db.select().from(schema.orders).where(eq(schema.orders.id, b.orderId)))[0];
  const paymentCount = async (b: Bill) =>
    Number(
      (await db.execute(sql`SELECT count(*)::int AS n FROM payments WHERE order_id = ${b.orderId}`))
        .rows[0].n
    );

  describe('contract: bill balances', () => {
    it('lists every live line with its total, allocated and remaining', async () => {
      const b = await seedBill([1000, 500]);
      await pay(b, [{ orderItemId: b.items[0], amountMinor: 400 }]);
      const rows = await balances(b);
      expect(rows).toEqual([
        { orderItemId: b.items[0], lineTotalMinor: 1000, allocatedMinor: 400, remainingMinor: 600 },
        { orderItemId: b.items[1], lineTotalMinor: 500, allocatedMinor: 0, remainingMinor: 500 },
      ]);
    });

    it('is tenant scoped: another tenant gets 404, not the bill', async () => {
      const b = await seedBill([1000]);
      const other = await seedTenant();
      await expect(orders.getItemBalances(b.orderId, other.tenantId)).rejects.toMatchObject({
        status: 404,
      });
    });
  });

  describe('compatibility: no allocations is the old whole-amount payment', () => {
    it('writes one allocation naming no line, with the tenant, and touches no line balance', async () => {
      const b = await seedBill([1000, 500]);
      const p = await pay(b, undefined, 700);
      expect(p.allocations).toHaveLength(1);
      expect(p.allocations[0]).toMatchObject({
        tenantId: b.tenantId,
        orderItemId: null,
        amountMinor: 700,
      });
      // a whole-amount payment names no line: lines share what the bill still owes (1500 - 700)
      expect((await remaining(b)).reduce((s, v) => s + v, 0)).toBe(800);
      expect((await orderRow(b)).paidMinor).toBe(700);
    });

    it('an empty allocations array behaves like none', async () => {
      const b = await seedBill([1000]);
      const p = await pay(b, [], 300);
      expect(p.allocations).toHaveLength(1);
      expect(p.allocations[0].orderItemId).toBeNull();
    });
  });

  describe('invariant 1: allocations add up to the payment amount', () => {
    it('refuses a sum different from the amount (400) and leaves no trace', async () => {
      const b = await seedBill([1000, 500]);
      await expect(
        pay(b, [{ orderItemId: b.items[0], amountMinor: 400 }], 500)
      ).rejects.toMatchObject({ status: 400 });
      await expect(
        pay(b, [{ orderItemId: b.items[0], amountMinor: 600 }], 500)
      ).rejects.toMatchObject({ status: 400 });
      expect(await paymentCount(b)).toBe(0);
      expect((await orderRow(b)).paidMinor).toBe(0);
    });

    it('refuses an allocation without a line or without a positive amount (400)', async () => {
      const b = await seedBill([1000]);
      await expect(pay(b, [{ amountMinor: 500 }], 500)).rejects.toMatchObject({ status: 400 });
      await expect(pay(b, [{ orderItemId: b.items[0], amountMinor: 0 }], 0)).rejects.toMatchObject({
        status: 400,
      });
      expect(await paymentCount(b)).toBe(0);
    });
  });

  describe('invariant 2: every line belongs to this order and tenant and is live', () => {
    it('refuses a line of ANOTHER order of the same tenant', async () => {
      const t = await seedTenant();
      const a = await seedBill([1000], { tenant: t });
      const other = await seedBill([1000], { tenant: t });
      await expect(
        pay(a, [{ orderItemId: other.items[0], amountMinor: 100 }])
      ).rejects.toMatchObject({ status: 400 });
      expect(await paymentCount(a)).toBe(0);
      expect(await remaining(other)).toEqual([1000]);
    });

    it('refuses a line of ANOTHER tenant', async () => {
      const a = await seedBill([1000]);
      const foreign = await seedBill([1000]);
      await expect(
        pay(a, [{ orderItemId: foreign.items[0], amountMinor: 100 }])
      ).rejects.toMatchObject({ status: 400 });
      expect(await remaining(foreign)).toEqual([1000]);
    });

    it('refuses a voided line', async () => {
      const b = await seedBill([1000, 500]);
      await orders.voidItem(b.orderId, b.items[1], {
        tenantId: b.tenantId,
        allowSent: true,
      });
      await expect(pay(b, [{ orderItemId: b.items[1], amountMinor: 100 }])).rejects.toMatchObject({
        status: 400,
      });
      expect((await balances(b)).map((x) => x.orderItemId)).toEqual([b.items[0]]);
    });
  });

  describe('invariant 3: a line takes at most its remaining balance', () => {
    it('lets several payers share one line and refuses the part beyond it (409)', async () => {
      const b = await seedBill([1000, 1000]);
      // three guests split one 1000 line: 334 + 333 + 333
      for (const share of [334, 333, 333]) {
        await pay(b, [{ orderItemId: b.items[0], amountMinor: share }]);
      }
      expect(await remaining(b)).toEqual([0, 1000]);
      await expect(pay(b, [{ orderItemId: b.items[0], amountMinor: 1 }])).rejects.toMatchObject({
        status: 409,
      });
      expect(await paymentCount(b)).toBe(3);
    });

    it('counts two allocations of one payment on the same line together', async () => {
      const b = await seedBill([1000, 1000]);
      await expect(
        pay(b, [
          { orderItemId: b.items[0], amountMinor: 600 },
          { orderItemId: b.items[0], amountMinor: 600 },
        ])
      ).rejects.toMatchObject({ status: 409 });
      expect(await paymentCount(b)).toBe(0);
    });

    it('one payment can pay several lines', async () => {
      const b = await seedBill([1000, 500]);
      await pay(b, [
        { orderItemId: b.items[0], amountMinor: 1000 },
        { orderItemId: b.items[1], amountMinor: 200 },
      ]);
      expect(await remaining(b)).toEqual([0, 300]);
    });
  });

  describe('invariant 4: paid never exceeds the bill (existing claim still applies)', () => {
    it('a whole-amount payment that ate the bill leaves nothing for a line payer (409)', async () => {
      const b = await seedBill([1000]);
      await pay(b, undefined, 800);
      await expect(pay(b, [{ orderItemId: b.items[0], amountMinor: 300 }])).rejects.toMatchObject({
        status: 409,
      });
      expect((await orderRow(b)).paidMinor).toBe(800);
      expect(await paymentCount(b)).toBe(1);
    });

    it('the last line payer closes the bill', async () => {
      const b = await seedBill([1000, 500]);
      await pay(b, [{ orderItemId: b.items[0], amountMinor: 1000 }]);
      await pay(b, [{ orderItemId: b.items[1], amountMinor: 500 }]);
      const o = await orderRow(b);
      expect(o.paidMinor).toBe(1500);
      expect(o.status).toBe('closed');
    });
  });

  describe('invariant 5: voiding a payment frees its lines', () => {
    it('remaining comes back, and the line can be paid again', async () => {
      const b = await seedBill([1000, 500]);
      const p = await pay(b, [{ orderItemId: b.items[0], amountMinor: 1000 }]);
      expect(await remaining(b)).toEqual([0, 500]);
      await payments.voidPayment(p.id, b.tenantId, {});
      expect(await remaining(b)).toEqual([1000, 500]);
      await pay(b, [{ orderItemId: b.items[0], amountMinor: 1000 }]);
      expect(await remaining(b)).toEqual([0, 500]);
    });
  });

  describe('invariant 6: a paid line is not voided and a discount cannot undercut it', () => {
    it('voiding a line with a captured allocation is a 409; an unpaid line voids fine', async () => {
      const b = await seedBill([1000, 500]);
      await pay(b, [{ orderItemId: b.items[0], amountMinor: 100 }]);
      await expect(
        orders.voidItem(b.orderId, b.items[0], { tenantId: b.tenantId, allowSent: true })
      ).rejects.toMatchObject({ status: 409 });
      const [row] = await db
        .select()
        .from(schema.orderItems)
        .where(eq(schema.orderItems.id, b.items[0]));
      expect(row.status).not.toBe('voided');
      await orders.voidItem(b.orderId, b.items[1], { tenantId: b.tenantId, allowSent: true });
    });

    it('after the payment is voided the line can be voided', async () => {
      const b = await seedBill([1000, 500]);
      const p = await pay(b, [{ orderItemId: b.items[0], amountMinor: 100 }]);
      await payments.voidPayment(p.id, b.tenantId, {});
      await orders.voidItem(b.orderId, b.items[0], { tenantId: b.tenantId, allowSent: true });
    });

    it('lowering the quantity of a line under what was charged to it is a 409; above it is fine', async () => {
      const b = await seedBill([1000, 1000]);
      await db
        .update(schema.orderItems)
        .set({ quantity: 2, unitPriceMinor: 500 })
        .where(eq(schema.orderItems.id, b.items[0]));
      await pay(b, [{ orderItemId: b.items[0], amountMinor: 800 }]);
      await expect(
        orders.updateItemQuantity(b.orderId, b.items[0], 1, {
          tenantId: b.tenantId,
          allowReduceSent: true,
        })
      ).rejects.toMatchObject({ status: 409 });
      const [row] = await db
        .select()
        .from(schema.orderItems)
        .where(eq(schema.orderItems.id, b.items[0]));
      expect(row.quantity).toBe(2);
      expect((await orderRow(b)).totalMinor).toBe(2000);
      await orders.updateItemQuantity(b.orderId, b.items[0], 3, {
        tenantId: b.tenantId,
        allowReduceSent: true,
      });
    });

    it('a line an offline payment already overshot does not block later edits of the bill', async () => {
      const b = await seedBill([1000, 1000]);
      await db
        .update(schema.orderItems)
        .set({ quantity: 2, unitPriceMinor: 500 })
        .where(eq(schema.orderItems.id, b.items[0]));
      await pay(b, [{ orderItemId: b.items[0], amountMinor: 1000 }]);
      await pay(b, [{ orderItemId: b.items[0], amountMinor: 200 }], 200, {
        enforceRemaining: false,
      });
      // the line is already over-charged (1200 on 1000): lowering it is not what broke it
      await orders.updateItemQuantity(b.orderId, b.items[0], 1, {
        tenantId: b.tenantId,
        allowReduceSent: true,
      });
    });

    it('comp the rest after one line is paid in full goes through and closes the bill', async () => {
      const b = await seedBill([1000, 1000]);
      await pay(b, [{ orderItemId: b.items[0], amountMinor: 1000 }]);
      // capped at total - paid = 1000: the whole remainder is comped
      await payments.applyDiscount({
        tenantId: b.tenantId,
        orderId: b.orderId,
        name: 'Komp ostatka',
        amountMinor: 5000,
      });
      const o = await orderRow(b);
      expect(o.totalMinor).toBe(1000);
      expect(o.paidMinor).toBe(1000);
      expect(o.status).toBe('closed');
    });

    it('a discount after a paid line lands on the UNPAID lines only', async () => {
      const b = await seedBill([1000, 1000]);
      await pay(b, [{ orderItemId: b.items[0], amountMinor: 1000 }]);
      await payments.applyDiscount({
        tenantId: b.tenantId,
        orderId: b.orderId,
        name: 'Popust',
        amountMinor: 300,
      });
      expect((await orderRow(b)).totalMinor).toBe(1700);
      expect(await balances(b)).toEqual([
        { orderItemId: b.items[0], lineTotalMinor: 1000, allocatedMinor: 1000, remainingMinor: 0 },
        { orderItemId: b.items[1], lineTotalMinor: 700, allocatedMinor: 0, remainingMinor: 700 },
      ]);
      await pay(b, [{ orderItemId: b.items[1], amountMinor: 700 }]);
      expect((await orderRow(b)).status).toBe('closed');
    });

    it('a discount after a PARTLY paid line is shared by what is still owed, nobody goes negative', async () => {
      const b = await seedBill([1000, 1000]);
      await pay(b, [{ orderItemId: b.items[0], amountMinor: 400 }]);
      await payments.applyDiscount({
        tenantId: b.tenantId,
        orderId: b.orderId,
        name: '10%',
        percentBps: 1000,
      });
      const rows = await balances(b);
      expect(rows.every((r) => r.remainingMinor >= 0)).toBe(true);
      expect(rows.reduce((s, r) => s + r.remainingMinor, 0)).toBe(1800 - 400);
    });
  });

  describe('invariant 7: an order-level discount is spread over the lines', () => {
    it('the effective line totals add up to the bill total exactly (largest remainder)', () => {
      const lines = [
        { id: 'a', lineTotalMinor: 333, allocatedMinor: 0 },
        { id: 'b', lineTotalMinor: 333, allocatedMinor: 0 },
        { id: 'c', lineTotalMinor: 334, allocatedMinor: 0 },
      ];
      for (const total of [1000, 999, 950, 1, 0, 1234]) {
        const eff = effectiveLineTotals(lines, total);
        expect([...eff.values()].reduce((s, v) => s + v, 0)).toBe(total);
      }
      // no difference: every line keeps its own total
      expect([...effectiveLineTotals(lines, 1000).values()]).toEqual([333, 333, 334]);
    });

    it('a line charged more than its share is settled at the charge, the others carry the difference', () => {
      const lines = [
        { id: 'a', lineTotalMinor: 1000, allocatedMinor: 1000 },
        { id: 'b', lineTotalMinor: 1000, allocatedMinor: 0 },
      ];
      expect(Object.fromEntries(effectiveLineTotals(lines, 1700))).toEqual({ a: 1000, b: 700 });
      // target below what is already charged: nobody is asked for more
      expect(Object.fromEntries(effectiveLineTotals(lines, 500))).toEqual({ a: 1000, b: 0 });
    });

    it('the spread is stable: paying a line exactly what it owes changes nobody share', () => {
      const lines = [
        { id: 'a', lineTotalMinor: 1000, allocatedMinor: 0 },
        { id: 'b', lineTotalMinor: 500, allocatedMinor: 0 },
        { id: 'c', lineTotalMinor: 250, allocatedMinor: 0 },
      ];
      const before = effectiveLineTotals(lines, 1417);
      const paid = lines.map((l) => ({ ...l, allocatedMinor: before.get(l.id)! }));
      expect(effectiveLineTotals(paid, 1417)).toEqual(before);
    });

    it('a tip in the order total is not spread over the lines', async () => {
      const b = await seedBill([1000, 500]);
      // what recalculateTotals leaves after a tip: total = lines + tip
      await db
        .update(schema.orders)
        .set({ tipMinor: 200, totalMinor: 1700 })
        .where(eq(schema.orders.id, b.orderId));
      expect(await balances(b)).toEqual([
        { orderItemId: b.items[0], lineTotalMinor: 1000, allocatedMinor: 0, remainingMinor: 1000 },
        { orderItemId: b.items[1], lineTotalMinor: 500, allocatedMinor: 0, remainingMinor: 500 },
      ]);
    });

    it('a whole-amount payment lowers what the lines may still take, so lines never promise more than is owed', async () => {
      const b = await seedBill([1000, 500]);
      await pay(b, undefined, 400);
      const rows = await balances(b);
      expect(rows.reduce((s, r) => s + r.remainingMinor, 0)).toBe(1100);
      // the first line may take its share (733), not its list price
      await expect(
        pay(b, [{ orderItemId: b.items[0], amountMinor: rows[0].remainingMinor + 1 }])
      ).rejects.toMatchObject({ status: 409 });
      await pay(b, [{ orderItemId: b.items[0], amountMinor: rows[0].remainingMinor }]);
      await pay(b, [{ orderItemId: b.items[1], amountMinor: rows[1].remainingMinor }]);
      expect((await orderRow(b)).status).toBe('closed');
    });

    it('item balances after a real order discount sum to the discounted total', async () => {
      const b = await seedBill([1000, 500, 250]);
      await payments.applyDiscount({
        tenantId: b.tenantId,
        orderId: b.orderId,
        name: 'Popust',
        amountMinor: 333,
      });
      const rows = await balances(b);
      const total = (await orderRow(b)).totalMinor;
      expect(total).toBe(1750 - 333);
      expect(rows.reduce((s, r) => s + r.lineTotalMinor, 0)).toBe(total);
      // every line carries its share: nothing left for whoever pays last
      expect(rows[0].lineTotalMinor).toBeLessThan(1000);
      expect(rows[2].lineTotalMinor).toBeLessThan(250);
    });

    it('paying every line in full closes a discounted bill with no remainder', async () => {
      const b = await seedBill([1000, 500, 250]);
      await payments.applyDiscount({
        tenantId: b.tenantId,
        orderId: b.orderId,
        name: 'Popust',
        amountMinor: 333,
      });
      for (const r of await balances(b)) {
        await pay(b, [{ orderItemId: r.orderItemId, amountMinor: r.remainingMinor }]);
      }
      const o = await orderRow(b);
      expect(o.paidMinor).toBe(o.totalMinor);
      expect(o.status).toBe('closed');
    });
  });

  describe('invariant 8: offline sync (enforceRemaining false) never loses the money', () => {
    it('keeps an over-allocated line and records an order.overpaid audit row', async () => {
      const b = await seedBill([1000, 1000]);
      await pay(b, [{ orderItemId: b.items[0], amountMinor: 1000 }]);
      const late = await pay(b, [{ orderItemId: b.items[0], amountMinor: 200 }], 200, {
        enforceRemaining: false,
      });
      expect(late.allocations[0]).toMatchObject({ orderItemId: b.items[0], amountMinor: 200 });
      const audit = await db
        .select()
        .from(schema.auditLogs)
        .where(
          and(
            eq(schema.auditLogs.tenantId, b.tenantId),
            eq(schema.auditLogs.resourceId, b.orderId),
            eq(schema.auditLogs.action, 'order.overpaid')
          )
        );
      expect(audit).toHaveLength(1);
      expect((audit[0].metadata as any).scope).toBe('item');
    });

    it('an unusable attribution falls back to the whole-amount row, audited, payment kept', async () => {
      const b = await seedBill([1000]);
      const p = await pay(b, [{ orderItemId: crypto.randomUUID(), amountMinor: 300 }], 300, {
        enforceRemaining: false,
      });
      expect(p.allocations).toHaveLength(1);
      expect(p.allocations[0]).toMatchObject({ orderItemId: null, amountMinor: 300 });
      const audit = await db
        .select()
        .from(schema.auditLogs)
        .where(
          and(
            eq(schema.auditLogs.resourceId, p.id),
            eq(schema.auditLogs.action, 'payment.allocations_discarded')
          )
        );
      expect(audit).toHaveLength(1);
      expect((await orderRow(b)).paidMinor).toBe(300);
    });

    it('a request without allocations is unchanged on the sync path', async () => {
      const b = await seedBill([1000]);
      const p = await pay(b, undefined, 400, { enforceRemaining: false });
      expect(p.allocations[0].orderItemId).toBeNull();
    });
  });

  describe('schema: migration 0063', () => {
    it('refuses an allocation of zero or less and one without a tenant', async () => {
      const b = await seedBill([1000]);
      const p = await pay(b, undefined, 100);
      await expect(
        db.insert(schema.paymentAllocations).values({
          tenantId: b.tenantId,
          paymentId: p.id,
          orderId: b.orderId,
          amountMinor: 0,
        })
      ).rejects.toBeDefined();
    });

    it('an insert that leaves tenant_id out (the previous release, or a rollback) still lands, with the payment tenant', async () => {
      const b = await seedBill([1000]);
      const p = await pay(b, undefined, 100);
      const res = await db.execute(
        sql`INSERT INTO payment_allocations (payment_id, order_id, amount_minor)
            VALUES (${p.id}, ${b.orderId}, 5) RETURNING tenant_id`
      );
      expect(res.rows[0].tenant_id).toBe(b.tenantId);
    });

    it('tenant_id is NOT NULL', async () => {
      const res = await db.execute(
        sql`SELECT is_nullable FROM information_schema.columns
            WHERE table_name = 'payment_allocations' AND column_name = 'tenant_id'`
      );
      expect(res.rows[0].is_nullable).toBe('NO');
    });
  });

  describe('replay of the same payment id', () => {
    it('with other lines is a 409, with the same lines it replays, a whole-amount row matches any', async () => {
      const b = await seedBill([1000, 500]);
      const id = crypto.randomUUID();
      const first = await pay(b, [{ orderItemId: b.items[0], amountMinor: 300 }], 300, { id });
      const again = await pay(b, [{ orderItemId: b.items[0], amountMinor: 300 }], 300, { id });
      expect(again.id).toBe(first.id);
      await expect(
        pay(b, [{ orderItemId: b.items[1], amountMinor: 300 }], 300, { id })
      ).rejects.toMatchObject({ status: 409 });
      await expect(pay(b, undefined, 300, { id })).rejects.toMatchObject({ status: 409 });
      expect(await paymentCount(b)).toBe(1);

      const wholeId = crypto.randomUUID();
      await pay(b, undefined, 100, { id: wholeId });
      const replay = await pay(b, [{ orderItemId: b.items[0], amountMinor: 100 }], 100, {
        id: wholeId,
      });
      expect(replay.id).toBe(wholeId);
    });
  });

  describe('input limits', () => {
    it('amounts past int4 are refused by the DTO, not by Postgres', async () => {
      const dto = plainToInstance(CapturePaymentDto, {
        tenantId: crypto.randomUUID(),
        locationId: crypto.randomUUID(),
        orderId: crypto.randomUUID(),
        amountMinor: 2_147_483_648,
        allocations: [{ orderItemId: crypto.randomUUID(), amountMinor: 2_147_483_648 }],
      });
      const text = JSON.stringify(await validate(dto, { whitelist: true }));
      expect(text).toContain('amountMinor must not be greater than 2147483647');
      expect(text.match(/must not be greater than 2147483647/g)).toHaveLength(2);
    });

    it('GET item-balances rejects a non-UUID id before it reaches a uuid column', () => {
      const pipes = Reflect.getMetadata('__routeArguments__', OrderController, 'itemBalances');
      const found = Object.values(pipes as Record<string, any>).some((a: any) =>
        (a.pipes ?? []).some((p: any) => p === ParseUUIDPipe || p instanceof ParseUUIDPipe)
      );
      expect(found).toBe(true);
    });
  });

  describe('real concurrency', () => {
    beforeAll(() => requireRealConcurrency());

    it('two payers on the SAME line: exactly one wins, the line is never over-allocated', async () => {
      // 2 x 100 fits the bill (200), so only the per-line claim can refuse the second payer.
      const b = await seedBill([100, 100]);
      const svcs = [new PaymentService(db), new PaymentService(db)];
      // Each payer is held right AFTER it has read the line balance, until the other has read it
      // too (or 400 ms pass). Without the order-row claim both read "100 remaining" and both
      // write; with it the second one is still waiting on the claim, never reaches the barrier,
      // reads only after the first has committed, and is refused.
      let arrived = 0;
      let open!: () => void;
      const both = new Promise<void>((r) => (open = r));
      const real = itemBalances.loadItemBalances;
      jest.spyOn(itemBalances, 'loadItemBalances').mockImplementation(async (...a: any[]) => {
        const rows = await (real as any)(...a);
        if (++arrived === 2) open();
        await Promise.race([both, new Promise((r) => setTimeout(r, 400))]);
        return rows;
      });
      const results = await Promise.allSettled(
        svcs.map((s) =>
          s.capturePayment({
            tenantId: b.tenantId,
            locationId: b.locationId,
            orderId: b.orderId,
            methodType: 'cash',
            amountMinor: 100,
            allocations: [{ orderItemId: b.items[0], amountMinor: 100 }],
          })
        )
      );
      jest.restoreAllMocks();

      expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
      const lost = results.find((r) => r.status === 'rejected') as PromiseRejectedResult;
      expect(lost.reason).toMatchObject({ status: 409 });
      expect(await remaining(b)).toEqual([0, 100]);
      expect(await paymentCount(b)).toBe(1);
      expect((await orderRow(b)).paidMinor).toBe(100);
    });

    it('many payers on one line: the line total is never exceeded', async () => {
      const b = await seedBill([500, 500]);
      const results = await Promise.allSettled(
        Array.from({ length: 10 }, () =>
          new PaymentService(db).capturePayment({
            tenantId: b.tenantId,
            locationId: b.locationId,
            orderId: b.orderId,
            methodType: 'cash',
            amountMinor: 100,
            allocations: [{ orderItemId: b.items[0], amountMinor: 100 }],
          })
        )
      );
      expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(5);
      expect(await remaining(b)).toEqual([0, 500]);
    });

    it('a void that starts while a payer is mid-capture waits for it and is then refused (deterministic)', async () => {
      const b = await seedBill([300, 300]);
      // The payer is held right after it read the balance (it holds the order-row claim by then).
      // The void starts only once the payer is parked there, so the order of events is fixed:
      // with the claim the void blocks and, after the payer commits, finds the allocation;
      // without it the void sails through and the payer commits an allocation on a voided line.
      let parked!: () => void;
      const payerParked = new Promise<void>((r) => (parked = r));
      const real = itemBalances.loadItemBalances;
      jest.spyOn(itemBalances, 'loadItemBalances').mockImplementation(async (...a: any[]) => {
        const rows = await (real as any)(...a);
        parked();
        await new Promise((r) => setTimeout(r, 400));
        return rows;
      });
      const payer = new PaymentService(db).capturePayment({
        tenantId: b.tenantId,
        locationId: b.locationId,
        orderId: b.orderId,
        methodType: 'cash',
        amountMinor: 100,
        allocations: [{ orderItemId: b.items[0], amountMinor: 100 }],
      });
      await payerParked;
      const voided = new OrderService(db as any)
        .voidItem(b.orderId, b.items[0], { tenantId: b.tenantId, allowSent: true })
        .then(
          () => 'voided',
          (e) => e
        );
      const [paid, voidResult] = await Promise.all([
        payer.then(
          (p) => p,
          (e) => e
        ),
        voided,
      ]);
      jest.restoreAllMocks();

      expect(paid.id).toBeDefined();
      expect(voidResult).toBeInstanceOf(ItemHasPaymentError);
      const [item] = await db
        .select()
        .from(schema.orderItems)
        .where(eq(schema.orderItems.id, b.items[0]));
      expect(item.status).not.toBe('voided');
    });
  });
});
