import * as crypto from 'node:crypto';
import { asc, eq } from 'drizzle-orm';
import * as schema from '../../src/database/schema';
import { KdsService } from '../../src/modules/kds/kds.service';
import { closePostgresTestDb, getPostgresTestDb } from './db';

/**
 * A kitchen bump writes a row into `order_status_history`, whose columns are the ORDER enum
 * (`order_status`). The service used to write the production-ticket ITEM labels there
 * ('preparing', 'completed'), which are not members of that enum: every "Start" and every
 * recall answered 500 on real Postgres (22P02) while the fake-DB unit tests, which check no
 * enum, stayed green. Only a real database can catch this, so it is pinned here.
 */
describe('KDS bump and recall write order-enum values into status history (Postgres)', () => {
  let db: Awaited<ReturnType<typeof getPostgresTestDb>>;
  let kds: KdsService;

  beforeAll(async () => {
    db = await getPostgresTestDb();
    kds = new KdsService(db);
  });

  afterAll(async () => {
    await closePostgresTestDb();
  });

  async function seed() {
    const suffix = `kdsh-${Date.now()}-${Math.random().toString(36).slice(2)}`;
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
    const [station] = await db
      .insert(schema.kitchenStations)
      .values({ tenantId: tenant.id, locationId: location.id, code: 'kuhinja', name: 'Kuhinja' })
      .returning();
    const [order] = await db
      .insert(schema.orders)
      .values({
        tenantId: tenant.id,
        locationId: location.id,
        orderNumber: 1,
        businessDate: '2026-10-27',
        status: 'sent',
        totalMinor: 1000,
      })
      .returning();
    const [orderItem] = await db
      .insert(schema.orderItems)
      .values({
        orderId: order.id,
        productName: 'Pljeskavica',
        quantity: 1,
        unitPriceMinor: 1000,
        lineTotalMinor: 1000,
        status: 'sent',
      })
      .returning();
    const [ticket] = await db
      .insert(schema.productionTickets)
      .values({
        tenantId: tenant.id,
        locationId: location.id,
        stationId: station.id,
        sourceOrderId: order.id,
        sourceOrderNumber: 1,
        sourceRoundId: crypto.randomUUID(),
        orderTypeSnapshot: 'dine_in',
        status: 'queued',
      })
      .returning();
    await db.insert(schema.productionTicketItems).values({
      productionTicketId: ticket.id,
      sourceOrderItemId: orderItem.id,
      nameSnapshot: 'Pljeskavica',
      quantitySnapshot: 1,
      status: 'queued',
    });
    return {
      tenantId: tenant.id as string,
      orderId: order.id as string,
      itemId: orderItem.id as string,
    };
  }

  async function history(orderId: string) {
    return db
      .select({
        fromStatus: schema.orderStatusHistory.fromStatus,
        toStatus: schema.orderStatusHistory.toStatus,
      })
      .from(schema.orderStatusHistory)
      .where(eq(schema.orderStatusHistory.orderId, orderId))
      .orderBy(asc(schema.orderStatusHistory.createdAt));
  }

  it('Start, ready and recall all succeed and record order-enum transitions', async () => {
    const s = await seed();

    await kds.bumpItem(s.itemId, { orderId: s.orderId, toStatus: 'preparing' }, s.tenantId);
    await kds.bumpItem(s.itemId, { orderId: s.orderId, toStatus: 'ready' }, s.tenantId);
    await kds.recallItem(s.itemId, { orderId: s.orderId }, s.tenantId);

    expect(await history(s.orderId)).toEqual([
      { fromStatus: 'sent', toStatus: 'in_progress' },
      { fromStatus: 'in_progress', toStatus: 'ready' },
      { fromStatus: 'ready', toStatus: 'in_progress' },
    ]);
  });

  it('a direct queued -> ready bump records sent -> ready', async () => {
    const s = await seed();

    await kds.bumpItem(s.itemId, { orderId: s.orderId, toStatus: 'ready' }, s.tenantId);

    expect(await history(s.orderId)).toEqual([{ fromStatus: 'sent', toStatus: 'ready' }]);
  });
});
