import { and, eq } from 'drizzle-orm';
import * as crypto from 'node:crypto';
import * as schema from '../../src/database/schema';
import { InventoryService } from '../../src/modules/inventory/inventory.service';
import { OrderService } from '../../src/modules/orders/order.service';
import { PaymentService } from '../../src/modules/payments/payment.service';
import { SyncService } from '../../src/modules/sync/sync.service';
import { closePostgresTestDb, getPostgresTestDb } from './db';

/**
 * Fiscal training mode, cloud side: the first real fiscal receipt of a location is recorded once and
 * never changed, and the closing payment may say what kind of receipt it was (fiscal, training or
 * non_fiscal) so reports can keep training out of turnover. Real SQL, real SyncService.
 */
describe('Fiscal training closed and receipt kind (real Postgres)', () => {
  let db: Awaited<ReturnType<typeof getPostgresTestDb>>;
  beforeAll(async () => {
    db = await getPostgresTestDb();
  });
  afterAll(async () => {
    await closePostgresTestDb();
  });

  const sync = () => {
    const inventory = new InventoryService(db, undefined as any);
    return new SyncService(
      db,
      new OrderService(db, undefined, inventory),
      new PaymentService(db, undefined, inventory),
      {} as any,
      {} as any
    );
  };

  async function seed(catalogPrice = 98000) {
    const suffix = `pdiff-${Date.now()}-${Math.random().toString(36).slice(2)}`;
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
    const [product] = await db
      .insert(schema.products)
      .values({ tenantId: tenant.id, name: 'Rucak', basePriceMinor: catalogPrice })
      .returning();
    const [order] = await db
      .insert(schema.orders)
      .values({
        tenantId: tenant.id,
        locationId: loc.id,
        orderNumber: 1,
        businessDate: '2026-12-23',
        status: 'open',
      })
      .returning();
    return {
      tenantId: tenant.id as string,
      locationId: loc.id as string,
      orderId: order.id as string,
      productId: product.id as string,
    };
  }

  type Seed = Awaited<ReturnType<typeof seed>>;

  const closedEvent = (s: Seed, closedAt: string, firstDocumentId: string) =>
    ({
      eventId: crypto.randomUUID(),
      tenantId: s.tenantId,
      gatewayId: 'gw-test',
      aggregateType: 'fiscal',
      aggregateId: s.locationId,
      eventType: 'fiscal.training_closed',
      occurredAt: new Date().toISOString(),
      payload: { tenantId: s.tenantId, locationId: s.locationId, closedAt, firstDocumentId },
    }) as any;
  const ingest = (s: Seed, event: any) =>
    sync().ingestEvent(s.tenantId, crypto.randomUUID(), event, s.locationId);
  const settings = async (s: Seed) =>
    (
      await db
        .select()
        .from(schema.fiscalLocationSettings)
        .where(
          and(
            eq(schema.fiscalLocationSettings.tenantId, s.tenantId),
            eq(schema.fiscalLocationSettings.locationId, s.locationId)
          )
        )
    )[0];

  it('records the first real receipt once and a later event never changes it', async () => {
    const s = await seed();
    expect((await ingest(s, closedEvent(s, '2026-12-20T10:00:00.000Z', 'doc-1'))).status).toBe(
      'accepted'
    );
    await ingest(s, closedEvent(s, '2026-12-25T10:00:00.000Z', 'doc-2'));
    const row = await settings(s);
    expect(row.fiscalTrainingClosedAt?.toISOString()).toBe('2026-12-20T10:00:00.000Z');
    expect(row.fiscalTrainingFirstDocumentId).toBe('doc-1');
    expect(row.version).toBe(0);
  });

  it('writes only the device location and tenant: another restaurant stays open', async () => {
    const a = await seed();
    const b = await seed();
    await ingest(a, closedEvent(a, '2026-12-20T10:00:00.000Z', 'doc-1'));
    expect(await settings(b)).toBeUndefined();
  });

  it('a senseless closedAt is rejected and writes nothing', async () => {
    const s = await seed();
    const result = await ingest(s, closedEvent(s, 'not a date', 'doc-1'));
    expect(result.status).toBe('rejected');
    expect(await settings(s)).toBeUndefined();
  });

  const paymentEvent = (s: Seed, receiptKind?: string) =>
    ({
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
        methodType: 'cash',
        amountMinor: 98000,
        ...(receiptKind ? { receiptKind } : {}),
      },
    }) as any;
  const addItem = async (s: Seed) =>
    ingest(s, {
      eventId: crypto.randomUUID(),
      tenantId: s.tenantId,
      gatewayId: 'gw-test',
      aggregateType: 'order',
      aggregateId: s.orderId,
      eventType: 'order.item_added.offline',
      occurredAt: new Date().toISOString(),
      payload: {
        clientOrderId: s.orderId,
        clientItemId: crypto.randomUUID(),
        productId: s.productId,
        productName: 'Rucak',
        quantity: 1,
        unitPriceMinor: 98000,
      },
    } as any);
  const kindOf = async (s: Seed) =>
    (await db.select().from(schema.orders).where(eq(schema.orders.id, s.orderId)))[0].receiptKind;

  it('stores training on the order when the closing payment says so', async () => {
    const s = await seed();
    await addItem(s);
    expect((await ingest(s, paymentEvent(s, 'training'))).status).toBe('accepted');
    expect(await kindOf(s)).toBe('training');
  });

  it('a payment without receiptKind (older gateway) stays fiscal', async () => {
    const s = await seed();
    await addItem(s);
    await ingest(s, paymentEvent(s));
    expect(await kindOf(s)).toBe('fiscal');
  });

  it('an unknown receiptKind is ignored and the order stays fiscal', async () => {
    const s = await seed();
    await addItem(s);
    expect((await ingest(s, paymentEvent(s, 'bogus'))).status).toBe('accepted');
    expect(await kindOf(s)).toBe('fiscal');
  });

  it('a bill created in training mode is marked training from the start', async () => {
    const s = await seed();
    const orderId = crypto.randomUUID();
    const result = await ingest(s, {
      eventId: crypto.randomUUID(),
      tenantId: s.tenantId,
      gatewayId: 'gw-test',
      aggregateType: 'order',
      aggregateId: orderId,
      eventType: 'order.created.offline',
      occurredAt: new Date().toISOString(),
      payload: {
        clientOrderId: orderId,
        locationId: s.locationId,
        businessDate: '2026-12-28',
        receiptKind: 'training',
      },
    } as any);
    expect(result.status).toBe('accepted');
    const [row] = await db.select().from(schema.orders).where(eq(schema.orders.id, orderId));
    expect(row.receiptKind).toBe('training');
  });

  it('an earlier partial payment is re-booked when the closing one says training', async () => {
    const s = await seed();
    await addItem(s);
    const partial = paymentEvent(s);
    partial.payload.amountMinor = 40000;
    await ingest(s, partial);
    expect(await kindOf(s)).toBe('fiscal');
    const closing = paymentEvent(s, 'training');
    closing.payload.amountMinor = 58000;
    await ingest(s, closing);
    expect(await kindOf(s)).toBe('training');
  });
});
