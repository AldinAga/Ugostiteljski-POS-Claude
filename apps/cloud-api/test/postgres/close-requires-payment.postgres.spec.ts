import { and, eq } from 'drizzle-orm';
import { Pool } from 'pg';
import { drizzle as drizzlePg } from 'drizzle-orm/node-postgres';
import * as schema from '../../src/database/schema';
import { closeOrderIfFullyPaid } from '../../src/modules/orders/close-order';
import { OrderService } from '../../src/modules/orders/order.service';
import { requireRealConcurrency } from './concurrency-guard';
import { closePostgresTestDb, getPostgresTestDb } from './db';

/**
 * POST /orders/:id/close and PATCH /orders/:id/status -> closed used to flip any live bill to
 * 'closed' with no look at the money: revenue with no payment, fiscal receipt or stock deduction.
 * They now run the same claim a payment does (UPDATE ... WHERE open AND paid >= total). These
 * run that predicate on a real Postgres; the in-memory unit harness cannot evaluate it.
 */
describe('Closing a bill requires payment (Postgres)', () => {
  let db: Awaited<ReturnType<typeof getPostgresTestDb>>;
  let consume: jest.Mock;
  let orders: OrderService;

  beforeAll(async () => {
    db = await getPostgresTestDb();
  });

  beforeEach(() => {
    consume = jest.fn().mockResolvedValue(undefined);
    orders = new OrderService(db, undefined, { consumeForOrder: consume } as any);
  });

  afterAll(async () => {
    await closePostgresTestDb();
  });

  async function seed() {
    const suffix = `cls-${Date.now()}-${Math.random().toString(36).slice(2)}`;
    const [tenant] = await db
      .insert(schema.tenants)
      .values({ name: `Tenant ${suffix}`, slug: `tenant-${suffix}` })
      .returning();
    const [le] = await db
      .insert(schema.legalEntities)
      .values({ tenantId: tenant.id, name: `LE ${suffix}`, isDefault: true })
      .returning();
    const [location] = await db
      .insert(schema.locations)
      .values({
        tenantId: tenant.id,
        legalEntityId: le.id,
        name: `L ${suffix}`,
        code: `l-${suffix}`,
      })
      .returning();
    const [area] = await db
      .insert(schema.areas)
      .values({ locationId: location.id, name: 'Sala', code: `sala-${suffix}` })
      .returning();
    const [table] = await db
      .insert(schema.tables)
      .values({ areaId: area.id, number: 1, status: 'occupied' })
      .returning();
    const [manager] = await db
      .insert(schema.employees)
      .values({ tenantId: tenant.id, firstName: 'Men', lastName: 'Adzer' })
      .returning();
    return {
      tenantId: tenant.id as string,
      locationId: location.id as string,
      tableId: table.id as string,
      managerId: manager.id as string,
    };
  }
  type Seed = Awaited<ReturnType<typeof seed>>;

  async function bill(
    s: Seed,
    totalMinor: number,
    paidMinor: number,
    status: 'sent' | 'served' | 'open' = 'sent'
  ) {
    const [order] = await db
      .insert(schema.orders)
      .values({
        tenantId: s.tenantId,
        locationId: s.locationId,
        tableId: s.tableId,
        orderNumber: Math.floor(Math.random() * 1_000_000),
        businessDate: '2026-12-18',
        status,
        totalMinor,
        paidMinor,
      })
      .returning();
    return order.id as string;
  }

  const row = async (id: string) =>
    (await db.select().from(schema.orders).where(eq(schema.orders.id, id)))[0];
  const tableStatus = async (s: Seed) =>
    (await db.select().from(schema.tables).where(eq(schema.tables.id, s.tableId)))[0].status;
  const history = (id: string) =>
    db.select().from(schema.orderStatusHistory).where(eq(schema.orderStatusHistory.orderId, id));
  const audits = (id: string) =>
    db
      .select()
      .from(schema.auditLogs)
      .where(
        and(eq(schema.auditLogs.resourceId, id), eq(schema.auditLogs.action, 'order.force_close'))
      );

  it('refuses to close an unpaid bill with 409 and writes nothing', async () => {
    const s = await seed();
    const id = await bill(s, 1000, 0);

    await expect(orders.closeOrder(id, { tenantId: s.tenantId })).rejects.toMatchObject({
      status: 409,
    });
    await expect(orders.changeStatus(id, 'closed', { tenantId: s.tenantId })).rejects.toMatchObject(
      { status: 409 }
    );

    expect((await row(id)).status).toBe('sent');
    expect(await history(id)).toHaveLength(0);
    expect(await tableStatus(s)).toBe('occupied');
    expect(consume).not.toHaveBeenCalled();
  });

  it('refuses a partly paid bill', async () => {
    const s = await seed();
    const id = await bill(s, 1000, 400, 'served');

    await expect(orders.closeOrder(id, { tenantId: s.tenantId })).rejects.toMatchObject({
      status: 409,
    });
    expect((await row(id)).status).toBe('served');
  });

  it('closes a fully paid bill, frees the table and consumes stock', async () => {
    const s = await seed();
    const id = await bill(s, 1000, 1000);

    const res = await orders.closeOrder(id, { tenantId: s.tenantId });

    expect(res.status).toBe('closed');
    expect((await row(id)).closedAt).not.toBeNull();
    expect(await tableStatus(s)).toBe('available');
    expect(consume).toHaveBeenCalledTimes(1);
    expect(consume.mock.calls[0][1]).toMatchObject({ tenantId: s.tenantId, orderId: id });
    expect(await history(id)).toHaveLength(1);
  });

  it('closes a bill with total 0 (comped / emptied) without a payment', async () => {
    const s = await seed();
    const id = await bill(s, 0, 0);

    const res = await orders.changeStatus(id, 'closed', { tenantId: s.tenantId });

    expect(res.status).toBe('closed');
    expect(consume).toHaveBeenCalledTimes(1);
  });

  it('a force close needs a reason, even when the caller holds the permission', async () => {
    const s = await seed();
    const id = await bill(s, 1000, 0);

    for (const reason of ['', '   ']) {
      await expect(
        orders.closeOrder(id, {
          tenantId: s.tenantId,
          forceClose: { reason, actorId: s.managerId },
        })
      ).rejects.toMatchObject({ status: 400 });
    }
    expect((await row(id)).status).toBe('sent');
  });

  it('a force close closes the unpaid bill, with history note, audit row and stock consumption', async () => {
    const s = await seed();
    const id = await bill(s, 1000, 0);

    const res = await orders.closeOrder(id, {
      tenantId: s.tenantId,
      forceClose: { reason: 'Gost otišao bez plaćanja', actorId: s.managerId },
    });

    expect(res.status).toBe('closed');
    expect((await row(id)).paidMinor).toBe(0);
    expect(await tableStatus(s)).toBe('available');
    expect(consume).toHaveBeenCalledTimes(1);

    const [h] = await history(id);
    expect(h.toStatus).toBe('closed');
    expect(h.employeeId).toBe(s.managerId);
    expect(h.note).toContain('Gost otišao bez plaćanja');

    const [a] = await audits(id);
    expect(a).toMatchObject({
      tenantId: s.tenantId,
      actorType: 'employee',
      actorId: s.managerId,
      resourceType: 'order',
    });
    expect(a.before).toMatchObject({ totalMinor: 1000, paidMinor: 0 });
    expect(a.metadata).toMatchObject({ reason: 'Gost otišao bez plaćanja' });
  });

  it('a force close cannot reopen or touch an already cancelled bill', async () => {
    const s = await seed();
    const id = await bill(s, 1000, 0);
    await db.update(schema.orders).set({ status: 'cancelled' }).where(eq(schema.orders.id, id));

    await expect(
      orders.closeOrder(id, {
        tenantId: s.tenantId,
        forceClose: { reason: 'x', actorId: s.managerId },
      })
    ).rejects.toMatchObject({ status: 400 });
    expect((await row(id)).status).toBe('cancelled');
    expect(await audits(id)).toHaveLength(0);
  });

  it("another tenant's bill is a 404, and nothing is written, even with force", async () => {
    const a = await seed();
    const b = await seed();
    const id = await bill(b, 1000, 1000);

    await expect(
      orders.closeOrder(id, {
        tenantId: a.tenantId,
        forceClose: { reason: 'x', actorId: a.managerId },
      })
    ).rejects.toMatchObject({ status: 404 });
    expect((await row(id)).status).toBe('sent');
    expect(consume).not.toHaveBeenCalled();
  });

  it('the force flag does not apply to other transitions', async () => {
    const s = await seed();
    const id = await bill(s, 1000, 0);

    await expect(
      orders.changeStatus(id, 'cancelled', {
        tenantId: s.tenantId,
        forceClose: { reason: 'x', actorId: s.managerId },
      })
    ).rejects.toMatchObject({ status: 400 });
  });

  describe('concurrency (real server)', () => {
    beforeAll(() => requireRealConcurrency());

    it('two simultaneous closes of a paid bill produce one close, one stock consumption', async () => {
      const s = await seed();
      const id = await bill(s, 1000, 1000);

      const results = await Promise.all([
        orders.closeOrder(id, { tenantId: s.tenantId }),
        orders.closeOrder(id, { tenantId: s.tenantId }),
      ]);

      expect(results.map((r) => r.status)).toEqual(['closed', 'closed']);
      expect(consume).toHaveBeenCalledTimes(1);
      expect(await history(id)).toHaveLength(1);
    });

    it('a close racing the payment-driven close: one winner, stock consumed once', async () => {
      const s = await seed();
      const id = await bill(s, 1000, 1000);
      const paymentConsume = jest.fn().mockResolvedValue(undefined);
      const pool = new Pool({ connectionString: process.env.DATABASE_URL });
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        const txDb = drizzlePg(client, { schema });
        // The payment's own close claim holds the row, uncommitted.
        const won = await closeOrderIfFullyPaid(txDb, {
          orderId: id,
          tenantId: s.tenantId,
          inventory: { consumeForOrder: paymentConsume },
        });
        expect(won).not.toBeNull();
        const closing = orders.closeOrder(id, { tenantId: s.tenantId });
        closing.catch(() => undefined);
        await new Promise((r) => setTimeout(r, 300));
        await client.query('COMMIT');
        // The endpoint's claim waited, re-checked the row and found it already closed.
        await expect(closing).resolves.toMatchObject({ status: 'closed' });
      } finally {
        client.release();
        await pool.end();
      }
      expect(paymentConsume).toHaveBeenCalledTimes(1);
      expect(consume).not.toHaveBeenCalled();
      expect(await history(id)).toHaveLength(0);
    });
  });
});
