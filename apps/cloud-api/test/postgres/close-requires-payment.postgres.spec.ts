import { and, eq, sql } from 'drizzle-orm';
import { RoleService } from '../../src/modules/auth/role.service';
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
  const audits = (id: string, action = 'order.force_close') =>
    db
      .select()
      .from(schema.auditLogs)
      .where(and(eq(schema.auditLogs.resourceId, id), eq(schema.auditLogs.action, action)));
  const addItem = (orderId: string, status: 'pending' | 'voided' = 'pending') =>
    db.insert(schema.orderItems).values({ orderId, productName: 'Kafa', status, quantity: 1 });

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

  describe('after a genuine licence expiry (lapsedFinish)', () => {
    it('a sent bill with ZERO payments still cannot be closed: 409, nothing written', async () => {
      const s = await seed();
      const id = await bill(s, 1000, 0);
      for (const call of [
        () => orders.closeOrder(id, { tenantId: s.tenantId, lapsedFinish: true }),
        () => orders.changeStatus(id, 'closed', { tenantId: s.tenantId, lapsedFinish: true }),
      ]) {
        await expect(call()).rejects.toMatchObject({ status: 409 });
      }
      expect((await row(id)).status).toBe('sent');
      expect(await history(id)).toHaveLength(0);
      expect(await tableStatus(s)).toBe('occupied');
    });

    it('a fully paid sent bill is closed (finishing existing work still works)', async () => {
      const s = await seed();
      const id = await bill(s, 1000, 1000);
      const res = await orders.closeOrder(id, { tenantId: s.tenantId, lapsedFinish: true });
      expect(res.status).toBe('closed');
    });

    it('force-close is refused with 402 subscription_expired and writes nothing', async () => {
      const s = await seed();
      const id = await bill(s, 1000, 0);
      await expect(
        orders.closeOrder(id, {
          tenantId: s.tenantId,
          lapsedFinish: true,
          forceClose: { reason: 'gost otišao' },
        })
      ).rejects.toMatchObject({ status: 402 });
      expect((await row(id)).status).toBe('sent');
    });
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

  it('closes a comped bill (total 0 with a live line) and audits it as order.close_zero', async () => {
    const s = await seed();
    const id = await bill(s, 0, 0);
    await addItem(id);
    await addItem(id, 'voided');

    const res = await orders.changeStatus(id, 'closed', {
      tenantId: s.tenantId,
      employeeId: s.managerId,
    });

    expect(res.status).toBe('closed');
    expect(consume).toHaveBeenCalledTimes(1);
    const [h] = await history(id);
    expect(h.note).toContain('total');
    expect(h.employeeId).toBe(s.managerId);
    const [a] = await audits(id, 'order.close_zero');
    expect(a).toMatchObject({ actorId: s.managerId, tenantId: s.tenantId });
    expect(await audits(id)).toHaveLength(0);
  });

  it('refuses to close an EMPTY sent bill (no line, or only voided lines) without force', async () => {
    const s = await seed();
    const empty = await bill(s, 0, 0);
    const onlyVoided = await bill(s, 0, 0);
    await addItem(onlyVoided, 'voided');

    for (const id of [empty, onlyVoided]) {
      await expect(orders.closeOrder(id, { tenantId: s.tenantId })).rejects.toMatchObject({
        status: 409,
      });
      expect((await row(id)).status).toBe('sent');
      expect(await audits(id, 'order.close_zero')).toHaveLength(0);
    }
    // The rollback took the claim's stock consumption with it only if nothing was committed.
    expect(await history(empty)).toHaveLength(0);
    expect(await tableStatus(s)).toBe('occupied');
  });

  it('an empty bill CAN be closed by the manager override, with a reason', async () => {
    const s = await seed();
    const id = await bill(s, 0, 0);

    const res = await orders.closeOrder(id, {
      tenantId: s.tenantId,
      employeeId: s.managerId,
      forceClose: { reason: 'Prazan račun, greška' },
    });

    expect(res.status).toBe('closed');
    expect(await audits(id)).toHaveLength(1);
  });

  it('a force close of an ALREADY PAID bill is refused: the override is for unpaid money only', async () => {
    const s = await seed();
    const id = await bill(s, 1000, 1000);

    await expect(
      orders.closeOrder(id, {
        tenantId: s.tenantId,
        employeeId: s.managerId,
        forceClose: { reason: 'x' },
      })
    ).rejects.toMatchObject({ status: 409 });
    expect((await row(id)).status).toBe('sent');
    expect(await audits(id)).toHaveLength(0);
    expect(await history(id)).toHaveLength(0);
  });

  it('closeOrderIfFullyPaid refuses a force without a reason (type and runtime)', async () => {
    const s = await seed();
    const id = await bill(s, 1000, 0);

    await expect(
      db.transaction((tx) =>
        closeOrderIfFullyPaid(tx, { orderId: id, tenantId: s.tenantId, force: { reason: ' ' } })
      )
    ).rejects.toMatchObject({ status: 400 });
    expect((await row(id)).status).toBe('sent');
  });

  it('a force close needs a reason, even when the caller holds the permission', async () => {
    const s = await seed();
    const id = await bill(s, 1000, 0);

    for (const reason of ['', '   ']) {
      await expect(
        orders.closeOrder(id, {
          tenantId: s.tenantId,
          employeeId: s.managerId,
          forceClose: { reason },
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
      employeeId: s.managerId,
      forceClose: { reason: 'Gost otišao bez plaćanja' },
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
        employeeId: s.managerId,
        forceClose: { reason: 'x' },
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
        employeeId: a.managerId,
        forceClose: { reason: 'x' },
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
        employeeId: s.managerId,
        forceClose: { reason: 'x' },
      })
    ).rejects.toMatchObject({ status: 400 });
  });

  it('a plain status change is a claim on the status it validated: a row moved meanwhile gives 409, not a blind overwrite', async () => {
    const s = await seed();
    const id = await bill(s, 1000, 0);
    // The service reads 'sent'; the row is 'served' by the time its UPDATE runs.
    const real = orders as any;
    const original = real.ensureOrder.bind(real);
    real.ensureOrder = async (...args: any[]) => {
      const order = await original(...args);
      await db.update(schema.orders).set({ status: 'served' }).where(eq(schema.orders.id, id));
      return order;
    };

    await expect(
      orders.changeStatus(id, 'in_progress', { tenantId: s.tenantId })
    ).rejects.toMatchObject({ status: 409 });
    expect((await row(id)).status).toBe('served');
    expect(await history(id)).toHaveLength(0);
  });

  it('the status claim is tenant-scoped in the UPDATE itself', async () => {
    const a = await seed();
    const b = await seed();
    const id = await bill(b, 1000, 0);

    await expect(
      orders.changeStatus(id, 'cancelled', { tenantId: a.tenantId })
    ).rejects.toMatchObject({ status: 404 });
    expect((await row(id)).status).toBe('sent');
  });

  it('migration 0062 grants orders.force_close to NO role, whatever its name', async () => {
    const s = await seed();
    const [role] = await db
      .insert(schema.roles)
      .values({ tenantId: s.tenantId, name: 'Manager', isSystem: false })
      .returning();
    const { readMigrationFiles } = await import('./db');
    const m = readMigrationFiles().find((f) => f.tag === '0062_orders_force_close_permission')!;
    for (const stmt of m.statements) await db.execute(sql.raw(stmt));

    const granted = await db
      .select()
      .from(schema.rolePermissions)
      .where(
        and(
          eq(schema.rolePermissions.roleId, role.id),
          eq(schema.rolePermissions.permissionKey, 'orders.force_close')
        )
      );
    expect(granted).toHaveLength(0);
    const [r] = await db.select().from(schema.roles).where(eq(schema.roles.id, role.id));
    expect(r.permissions).not.toHaveProperty('orders.force_close');
    const [cat] = await db
      .select()
      .from(schema.permissions)
      .where(eq(schema.permissions.key, 'orders.force_close'));
    expect(cat).toBeDefined();
  });

  it('revoking a permission removes it from the junction AND the roles.permissions blob', async () => {
    const s = await seed();
    const [role] = await db
      .insert(schema.roles)
      .values({
        tenantId: s.tenantId,
        name: 'Custom',
        isSystem: false,
        permissions: { 'orders.force_close': true, 'orders.send': true },
      })
      .returning();
    await db
      .insert(schema.rolePermissions)
      .values({ roleId: role.id, permissionKey: 'orders.force_close' });

    await new RoleService(db as any).revokePermission(role.id, 'orders.force_close', s.tenantId);

    const [r] = await db.select().from(schema.roles).where(eq(schema.roles.id, role.id));
    expect(r.permissions).toEqual({ 'orders.send': true });
    expect(
      await db
        .select()
        .from(schema.rolePermissions)
        .where(eq(schema.rolePermissions.roleId, role.id))
    ).toHaveLength(0);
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
