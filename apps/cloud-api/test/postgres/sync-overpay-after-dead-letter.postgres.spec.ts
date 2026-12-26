import { and, eq } from 'drizzle-orm';
import * as crypto from 'node:crypto';
import * as schema from '../../src/database/schema';
import { InventoryService } from '../../src/modules/inventory/inventory.service';
import { OrderService } from '../../src/modules/orders/order.service';
import { PaymentService } from '../../src/modules/payments/payment.service';
import { SyncService } from '../../src/modules/sync/sync.service';
import { closePostgresTestDb, getPostgresTestDb } from './db';

/**
 * What the cloud does when the Site Gateway's outbox delivers a payment AFTER one of the
 * order's earlier events was dead-lettered. The gateway does not hold later events behind a
 * dead-lettered row (outbox-lanes.ts, earlierBlocksSql), so the order's `order.item_added.offline`
 * for a 4000 line can be dead-lettered while the 10000 payment for the whole bill still
 * arrives. The cloud has no sequence check: this spec pins what it does with that payment, on
 * the real SQL, so the behaviour is a decision and not an accident.
 */
describe('Sync: a payment that arrives after a dead-lettered item_added (real Postgres)', () => {
  let db: Awaited<ReturnType<typeof getPostgresTestDb>>;

  beforeAll(async () => {
    db = await getPostgresTestDb();
  });

  afterAll(async () => {
    await closePostgresTestDb();
  });

  function buildSync() {
    const inventory = new InventoryService(db, undefined as any);
    return new SyncService(
      db,
      new OrderService(db, undefined, inventory),
      new PaymentService(db, undefined, inventory),
      {} as any,
      {} as any
    );
  }

  // The cloud knows ONE line (6000). The gateway also sold a 4000 line whose item_added never
  // landed, so the till took 10000 for a bill the cloud holds at 6000.
  async function seedCloudOrderWithOneLine() {
    const suffix = `overpay-${Date.now()}-${Math.random().toString(36).slice(2)}`;
    const [tenant] = await db
      .insert(schema.tenants)
      .values({ name: `Tenant ${suffix}`, slug: `tenant-${suffix}` })
      .returning();
    const [legalEntity] = await db
      .insert(schema.legalEntities)
      .values({ tenantId: tenant.id, name: `LE ${suffix}`, isDefault: true })
      .returning();
    const [location] = await db
      .insert(schema.locations)
      .values({
        tenantId: tenant.id,
        legalEntityId: legalEntity.id,
        name: `Location ${suffix}`,
        code: `loc-${suffix}`,
      })
      .returning();
    const [order] = await db
      .insert(schema.orders)
      .values({
        tenantId: tenant.id,
        locationId: location.id,
        orderNumber: 1,
        businessDate: '2026-12-23',
        subtotalMinor: 6000,
        totalMinor: 6000,
      })
      .returning();
    await db.insert(schema.orderItems).values({
      orderId: order.id,
      productName: 'Rucak',
      quantity: 1,
      unitPriceMinor: 6000,
      lineTotalMinor: 6000,
    });
    return {
      tenantId: tenant.id as string,
      locationId: location.id as string,
      orderId: order.id as string,
    };
  }

  function paymentEvent(
    s: { tenantId: string; orderId: string; locationId: string },
    amountMinor: number
  ) {
    return {
      eventId: crypto.randomUUID(),
      tenantId: s.tenantId,
      gatewayId: 'gw-test',
      aggregateType: 'order',
      aggregateId: s.orderId,
      eventType: 'order.payment_recorded.offline',
      occurredAt: new Date().toISOString(),
      payload: {
        clientOrderId: s.orderId,
        clientPaymentId: crypto.randomUUID(),
        locationId: s.locationId,
        amountMinor,
        methodType: 'cash',
      },
    } as any;
  }

  async function readOrder(orderId: string) {
    const [o] = await db.select().from(schema.orders).where(eq(schema.orders.id, orderId));
    return o;
  }

  it('accepts the 10000 payment, keeps the money, closes the order and leaves one order.overpaid audit row', async () => {
    const s = await seedCloudOrderWithOneLine();

    const res = await buildSync().ingestEvent(
      s.tenantId,
      crypto.randomUUID(),
      paymentEvent(s, 10000),
      s.locationId
    );

    // Accepted, not rejected and not a 4xx: the gateway sees a success and never knows.
    expect(res.status).toBe('accepted');

    // The order total stays at what the cloud knows; the payment is bigger than it.
    expect(await readOrder(s.orderId)).toMatchObject({
      status: 'closed',
      totalMinor: 6000,
      paidMinor: 10000,
    });

    // The money is recorded in full: reports summing `payments` see what was really taken.
    const paid = await db
      .select({ amountMinor: schema.payments.amountMinor })
      .from(schema.payments)
      .where(eq(schema.payments.orderId, s.orderId));
    expect(paid.map((p: any) => Number(p.amountMinor))).toEqual([10000]);

    // The only trace is the audit row, with the size of the gap. Without it nothing flags the
    // order: its own total (6000) disagrees with its payments (10000) and nothing else says so.
    const audits = await db
      .select()
      .from(schema.auditLogs)
      .where(
        and(
          eq(schema.auditLogs.resourceId, s.orderId),
          eq(schema.auditLogs.action, 'order.overpaid')
        )
      );
    expect(audits).toHaveLength(1);
    expect(audits[0]).toMatchObject({
      tenantId: s.tenantId,
      metadata: expect.objectContaining({ amountMinor: 10000, overpaidMinor: 4000 }),
    });
  });

  it('control: a payment that fits the cloud total leaves no order.overpaid row', async () => {
    const s = await seedCloudOrderWithOneLine();

    const res = await buildSync().ingestEvent(
      s.tenantId,
      crypto.randomUUID(),
      paymentEvent(s, 6000),
      s.locationId
    );

    expect(res.status).toBe('accepted');
    expect(await readOrder(s.orderId)).toMatchObject({ status: 'closed', paidMinor: 6000 });
    const audits = await db
      .select()
      .from(schema.auditLogs)
      .where(
        and(
          eq(schema.auditLogs.resourceId, s.orderId),
          eq(schema.auditLogs.action, 'order.overpaid')
        )
      );
    expect(audits).toHaveLength(0);
  });
});
