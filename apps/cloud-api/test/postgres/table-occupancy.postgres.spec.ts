import * as crypto from 'node:crypto';
import { eq } from 'drizzle-orm';
import { drizzle as drizzlePg } from 'drizzle-orm/node-postgres';
import { Pool } from 'pg';
import * as schema from '../../src/database/schema';
import { closeOrderIfFullyPaid } from '../../src/modules/orders/close-order';
import { OrderService } from '../../src/modules/orders/order.service';
import { PaymentService } from '../../src/modules/payments/payment.service';
import { SyncService } from '../../src/modules/sync/sync.service';
import { requireRealConcurrency } from './concurrency-guard';
import { closePostgresTestDb, getPostgresTestDb } from './db';

/**
 * A table is occupied while ANY bill on it is open (review D1). Splitting a table into two
 * bills is ordinary (two couples, one table), and closing the first used to set the table
 * 'available' unconditionally -- the floor plan then showed a free table with a guest still
 * eating at it. These run the real NOT EXISTS predicate and the real row lock.
 */
describe('Table occupancy follows the open bills on it (Postgres)', () => {
  let db: Awaited<ReturnType<typeof getPostgresTestDb>>;
  let orders: OrderService;
  let payments: PaymentService;

  beforeAll(async () => {
    db = await getPostgresTestDb();
    orders = new OrderService(db);
    payments = new PaymentService(db);
  });

  afterAll(async () => {
    await closePostgresTestDb();
  });

  async function seed() {
    const suffix = `occ-${Date.now()}-${Math.random().toString(36).slice(2)}`;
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
    const [area] = await db
      .insert(schema.areas)
      .values({ locationId: location.id, name: 'Sala', code: `sala-${suffix}` })
      .returning();
    const [table] = await db
      .insert(schema.tables)
      .values({ areaId: area.id, number: 1, status: 'available' })
      .returning();
    const [otherTable] = await db
      .insert(schema.tables)
      .values({ areaId: area.id, number: 2, status: 'available' })
      .returning();
    return {
      tenantId: tenant.id as string,
      locationId: location.id as string,
      tableId: table.id as string,
      otherTableId: otherTable.id as string,
    };
  }

  type Seed = Awaited<ReturnType<typeof seed>>;

  /** An open 1000 bill on `tableId`, inserted directly so its total is fixed. */
  async function bill(s: Seed, tableId = s.tableId, orderNumber = 1) {
    const [order] = await db
      .insert(schema.orders)
      .values({
        tenantId: s.tenantId,
        locationId: s.locationId,
        tableId,
        orderNumber,
        businessDate: '2026-10-05',
        status: 'open',
        totalMinor: 1000,
      })
      .returning();
    return order.id as string;
  }

  async function occupy(tableId: string) {
    await db.update(schema.tables).set({ status: 'occupied' }).where(eq(schema.tables.id, tableId));
  }

  async function tableStatus(id: string) {
    const [t] = await db.select().from(schema.tables).where(eq(schema.tables.id, id));
    return t.status as string;
  }

  async function orderStatus(id: string) {
    const [o] = await db.select().from(schema.orders).where(eq(schema.orders.id, id));
    return o.status as string;
  }

  const payInFull = (s: Seed, orderId: string) =>
    payments.capturePayment({
      tenantId: s.tenantId,
      locationId: s.locationId,
      orderId,
      amountMinor: 1000,
    });

  it('opening a bill on a table marks the table occupied', async () => {
    const s = await seed();

    await orders.create({ tenantId: s.tenantId, locationId: s.locationId, tableId: s.tableId });

    expect(await tableStatus(s.tableId)).toBe('occupied');
    expect(await tableStatus(s.otherTableId)).toBe('available');
  });

  it('an order.created.offline event for a table marks it occupied', async () => {
    const s = await seed();
    const sync = new SyncService(db, orders, payments, {} as any, {} as any);
    const clientOrderId = crypto.randomUUID();

    const res = await sync.ingestEvent(
      s.tenantId,
      crypto.randomUUID(),
      {
        eventId: crypto.randomUUID(),
        gatewayId: 'gw-test',
        aggregateType: 'order',
        aggregateId: clientOrderId,
        eventType: 'order.created.offline',
        occurredAt: new Date().toISOString(),
        payload: { clientOrderId, locationId: s.locationId, tableId: s.tableId },
      } as any,
      s.locationId
    );

    expect(res.status).toBe('accepted');
    expect(await orderStatus(clientOrderId)).toBe('open');
    expect(await tableStatus(s.tableId)).toBe('occupied');
  });

  it('two bills on one table: paying the first keeps it occupied, paying the second frees it', async () => {
    const s = await seed();
    const first = await bill(s, s.tableId, 1);
    const second = await bill(s, s.tableId, 2);
    await occupy(s.tableId);

    await payInFull(s, first);
    expect(await orderStatus(first)).toBe('closed');
    expect(await tableStatus(s.tableId)).toBe('occupied');

    await payInFull(s, second);
    expect(await orderStatus(second)).toBe('closed');
    expect(await tableStatus(s.tableId)).toBe('available');
  });

  it('a status change (cancel) of one of two bills keeps the table occupied; closing the other frees it', async () => {
    const s = await seed();
    const first = await bill(s, s.tableId, 1);
    const second = await bill(s, s.tableId, 2);
    await occupy(s.tableId);

    await orders.changeStatus(first, 'cancelled', { tenantId: s.tenantId });
    expect(await orderStatus(first)).toBe('cancelled');
    expect(await tableStatus(s.tableId)).toBe('occupied');

    await orders.changeStatus(second, 'voided', { tenantId: s.tenantId });
    expect(await tableStatus(s.tableId)).toBe('available');
  });

  it('an open bill on ANOTHER table does not hold this one', async () => {
    const s = await seed();
    const here = await bill(s, s.tableId, 1);
    await bill(s, s.otherTableId, 2);
    await occupy(s.tableId);
    await occupy(s.otherTableId);

    await payInFull(s, here);

    expect(await tableStatus(s.tableId)).toBe('available');
    expect(await tableStatus(s.otherTableId)).toBe('occupied');
  });

  it.each(['draft', 'sent', 'in_progress', 'ready', 'served'] as const)(
    'a %s bill on the table still holds it',
    async (status) => {
      const s = await seed();
      const closing = await bill(s, s.tableId, 1);
      const remaining = await bill(s, s.tableId, 2);
      await db.update(schema.orders).set({ status }).where(eq(schema.orders.id, remaining));
      await occupy(s.tableId);

      await payInFull(s, closing);

      expect(await tableStatus(s.tableId)).toBe('occupied');
    }
  );

  describe('interleavings (real server)', () => {
    beforeAll(() => requireRealConcurrency());

    // Write skew: each close, alone, sees the OTHER bill still open (its close is uncommitted)
    // and leaves the table occupied -- both commit and the table is held by no bill at all.
    // The table row lock serialises the two decisions, so the second one sees the first close.
    it('two bills closed at the same time: the table ends available', async () => {
      const s = await seed();
      const first = await bill(s, s.tableId, 1);
      const second = await bill(s, s.tableId, 2);
      await occupy(s.tableId);
      await db.update(schema.orders).set({ paidMinor: 1000 }).where(eq(schema.orders.id, first));

      const pool = new Pool({ connectionString: process.env.DATABASE_URL });
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        const txDb = drizzlePg(client, { schema });
        const closed = await closeOrderIfFullyPaid(txDb, { orderId: first, tenantId: s.tenantId });
        expect(closed).not.toBeNull();

        const paying = payInFull(s, second);
        paying.catch(() => undefined); // observed below, after the commit
        await new Promise((r) => setTimeout(r, 300)); // let the second close reach the table
        await client.query('COMMIT');
        await paying;
      } finally {
        client.release();
        await pool.end();
      }

      expect(await orderStatus(first)).toBe('closed');
      expect(await orderStatus(second)).toBe('closed');
      expect(await tableStatus(s.tableId)).toBe('available');
    });

    // A bill opened (uncommitted) while the last other bill closes: the open has already
    // marked the table occupied and holds its row. The close must not then overwrite that with
    // 'available' from a snapshot that cannot see the new bill.
    it('a bill opened while the last other bill closes keeps the table occupied', async () => {
      const s = await seed();
      const closing = await bill(s, s.tableId, 1);
      await occupy(s.tableId);

      const pool = new Pool({ connectionString: process.env.DATABASE_URL });
      const client = await pool.connect();
      const newBill = crypto.randomUUID();
      try {
        await client.query('BEGIN');
        await client.query(
          `INSERT INTO orders (id, tenant_id, location_id, table_id, order_number, business_date, status)
           VALUES ($1, $2, $3, $4, 2, '2026-10-05', 'open')`,
          [newBill, s.tenantId, s.locationId, s.tableId]
        );
        await client.query(`UPDATE tables SET status = 'occupied' WHERE id = $1`, [s.tableId]);

        const paying = payInFull(s, closing);
        paying.catch(() => undefined);
        await new Promise((r) => setTimeout(r, 300)); // let the close reach the table row
        await client.query('COMMIT');
        await paying;
      } finally {
        client.release();
        await pool.end();
      }

      expect(await orderStatus(closing)).toBe('closed');
      expect(await orderStatus(newBill)).toBe('open');
      expect(await tableStatus(s.tableId)).toBe('occupied');
    });
  });
});
