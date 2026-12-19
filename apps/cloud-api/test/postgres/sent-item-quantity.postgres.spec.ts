import { and, eq } from 'drizzle-orm';
import { Pool } from 'pg';
import * as schema from '../../src/database/schema';
import { OrderService } from '../../src/modules/orders/order.service';
import { requireRealConcurrency } from './concurrency-guard';
import { closePostgresTestDb, getPostgresTestDb } from './db';

/**
 * PATCH /orders/:id/items/:itemId/quantity could cut a line already sent to the kitchen (10 -> 1)
 * with only orders.add_item and no trace. Lowering a sent line is now a partial void: it needs
 * orders.cancel_sent_item (decided by the controller, enforced here inside the write), a reason,
 * and leaves a history note plus an audit row; the UPDATE claims the quantity and status it read.
 */
describe('Lowering a sent item quantity (Postgres)', () => {
  let db: Awaited<ReturnType<typeof getPostgresTestDb>>;
  let orders: OrderService;

  beforeAll(async () => {
    db = await getPostgresTestDb();
  });
  beforeEach(() => {
    orders = new OrderService(db);
  });
  afterAll(async () => {
    await closePostgresTestDb();
  });

  async function seed(itemStatus: 'pending' | 'sent' = 'sent', quantity = 10) {
    const suffix = `qty-${Date.now()}-${Math.random().toString(36).slice(2)}`;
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
    const [employee] = await db
      .insert(schema.employees)
      .values({ tenantId: tenant.id, firstName: 'Men', lastName: 'Adzer' })
      .returning();
    const [order] = await db
      .insert(schema.orders)
      .values({
        tenantId: tenant.id,
        locationId: location.id,
        orderNumber: Math.floor(Math.random() * 1_000_000),
        businessDate: '2026-12-19',
        status: itemStatus === 'sent' ? 'sent' : 'open',
      })
      .returning();
    const [item] = await db
      .insert(schema.orderItems)
      .values({
        orderId: order.id,
        productName: 'Pivo',
        status: itemStatus,
        quantity,
        unitPriceMinor: 300,
      })
      .returning();
    return {
      tenantId: tenant.id as string,
      employeeId: employee.id as string,
      orderId: order.id as string,
      itemId: item.id as string,
    };
  }
  type Seed = Awaited<ReturnType<typeof seed>>;

  const qty = async (s: Seed) =>
    (await db.select().from(schema.orderItems).where(eq(schema.orderItems.id, s.itemId)))[0]
      .quantity;
  const history = (s: Seed) =>
    db
      .select()
      .from(schema.orderStatusHistory)
      .where(eq(schema.orderStatusHistory.orderId, s.orderId));
  const audits = (s: Seed) =>
    db
      .select()
      .from(schema.auditLogs)
      .where(
        and(
          eq(schema.auditLogs.resourceId, s.itemId),
          eq(schema.auditLogs.action, 'order.item_quantity_reduced')
        )
      );
  const reduce = (
    s: Seed,
    to: number,
    extra: { allowReduceSent?: boolean; reason?: string; tenantId?: string } = {}
  ) =>
    orders.updateItemQuantity(s.orderId, s.itemId, to, {
      tenantId: extra.tenantId ?? s.tenantId,
      employeeId: s.employeeId,
      allowReduceSent: extra.allowReduceSent ?? false,
      reason: extra.reason,
    });

  it('without orders.cancel_sent_item a sent line cannot be lowered: 403, nothing written', async () => {
    const s = await seed();

    await expect(reduce(s, 1, { reason: 'x' })).rejects.toMatchObject({ status: 403 });

    expect(await qty(s)).toBe(10);
    expect(await history(s)).toHaveLength(0);
    expect(await audits(s)).toHaveLength(0);
  });

  it('with the permission but no reason (or a blank one) it is a 400', async () => {
    const s = await seed();

    for (const reason of [undefined, '', '   ']) {
      await expect(reduce(s, 1, { allowReduceSent: true, reason })).rejects.toMatchObject({
        status: 400,
      });
    }
    expect(await qty(s)).toBe(10);
    expect(await audits(s)).toHaveLength(0);
  });

  it('with the permission and a reason it lowers the line, with history note and audit row', async () => {
    const s = await seed();

    await reduce(s, 4, { allowReduceSent: true, reason: 'Gost otkazao 6 piva' });

    expect(await qty(s)).toBe(4);
    const [h] = await history(s);
    expect(h.note).toContain('10 → 4');
    expect(h.note).toContain('Gost otkazao 6 piva');
    expect(h.employeeId).toBe(s.employeeId);
    const [a] = await audits(s);
    expect(a).toMatchObject({
      tenantId: s.tenantId,
      actorId: s.employeeId,
      before: { quantity: 10, status: 'sent' },
      after: { quantity: 4 },
    });
    expect((a.metadata as any).reason).toBe('Gost otkazao 6 piva');
  });

  it('raising a sent line needs no extra permission and writes no audit row', async () => {
    const s = await seed();

    await reduce(s, 12);

    expect(await qty(s)).toBe(12);
    expect(await audits(s)).toHaveLength(0);
  });

  it('a line not yet sent can be lowered without the permission or a reason', async () => {
    const s = await seed('pending');

    await reduce(s, 3);

    expect(await qty(s)).toBe(3);
    expect(await audits(s)).toHaveLength(0);
  });

  it("another tenant's line is a 404 and stays untouched, permission or not", async () => {
    const a = await seed();
    const b = await seed();

    await expect(
      reduce(b, 1, { tenantId: a.tenantId, allowReduceSent: true, reason: 'x' })
    ).rejects.toMatchObject({ status: 404 });

    expect(await qty(b)).toBe(10);
    expect(await audits(b)).toHaveLength(0);
  });

  describe('concurrency (real server)', () => {
    beforeAll(() => requireRealConcurrency());

    it('a line the kitchen moved on meanwhile is a 409, not an overwrite', async () => {
      const s = await seed();
      const pool = new Pool({ connectionString: process.env.DATABASE_URL });
      const client = await pool.connect();
      try {
        // The kitchen's own write holds the item row, uncommitted.
        await client.query('BEGIN');
        await client.query(`UPDATE order_items SET status = 'preparing' WHERE id = $1`, [s.itemId]);

        // Reads status 'sent' (the snapshot), then blocks on the row lock in the claim UPDATE.
        const pending = reduce(s, 1, { allowReduceSent: true, reason: 'x' }).then(
          () => 'ok',
          (e) => e
        );
        await new Promise((r) => setTimeout(r, 400));
        await client.query('COMMIT');

        const outcome = await pending;
        expect(outcome).toMatchObject({ status: 409 });
        expect(await qty(s)).toBe(10);
        expect(await audits(s)).toHaveLength(0);
        expect(await history(s)).toHaveLength(0);
      } finally {
        client.release();
        await pool.end();
      }
    });
  });
});
