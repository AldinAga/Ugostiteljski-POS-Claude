import { ConflictException, NotFoundException } from '@nestjs/common';
import { and, count, eq } from 'drizzle-orm';
import * as schema from '../../src/database/schema';
import { PaymentService } from '../../src/modules/payments/payment.service';
import { requireRealConcurrency } from './concurrency-guard';
import { closePostgresTestDb, getPostgresTestDb } from './db';

/**
 * Split bill on the real SQL: the claim UPDATE in PaymentService.capturePayment
 * is the only thing stopping an overpayment, and the harness-based unit spec
 * cannot evaluate `paid_minor + $1 <= total_minor`. These run the predicate
 * itself.
 */
describe('Split payment (PaymentService) on Postgres', () => {
  let db: Awaited<ReturnType<typeof getPostgresTestDb>>;
  let payments: PaymentService;

  beforeAll(async () => {
    db = await getPostgresTestDb();
    payments = new PaymentService(db);
  });

  afterAll(async () => {
    await closePostgresTestDb();
  });

  async function seed() {
    const suffix = `split-${Date.now()}-${Math.random().toString(36).slice(2)}`;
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
        businessDate: '2026-09-30',
        totalMinor: 10000,
      })
      .returning();
    const [cashSession] = await db
      .insert(schema.cashSessions)
      .values({ tenantId: tenant.id, locationId: location.id, openingFloatMinor: 0 })
      .returning();
    return {
      tenantId: tenant.id as string,
      locationId: location.id as string,
      orderId: order.id as string,
      cashSessionId: cashSession.id as string,
    };
  }

  async function readOrder(orderId: string) {
    const [o] = await db.select().from(schema.orders).where(eq(schema.orders.id, orderId));
    return o;
  }

  async function countPayments(orderId: string) {
    const [r] = await db
      .select({ n: count() })
      .from(schema.payments)
      .where(eq(schema.payments.orderId, orderId));
    return Number(r.n);
  }

  it('two partial payments close the order exactly once', async () => {
    const { tenantId, locationId, orderId, cashSessionId } = await seed();
    await payments.capturePayment({
      tenantId,
      locationId,
      orderId,
      amountMinor: 6000,
      methodType: 'cash',
      cashSessionId,
    });
    expect(await readOrder(orderId)).toMatchObject({ paidMinor: 6000, status: 'draft' });
    await payments.capturePayment({
      tenantId,
      locationId,
      orderId,
      amountMinor: 4000,
      methodType: 'card',
    });
    const o = await readOrder(orderId);
    expect(o).toMatchObject({ paidMinor: 10000, status: 'closed' });
    expect(o.closedAt).toBeTruthy();
    // R1: the cash share with a cash session wrote exactly one sale movement.
    const moves = await db
      .select()
      .from(schema.cashMovements)
      .where(eq(schema.cashMovements.cashSessionId, cashSessionId));
    expect(moves.map((m: any) => [m.type, m.amountMinor])).toEqual([['sale', 6000]]);
  });

  it('rejects overpayment and writes no payment row', async () => {
    const { tenantId, locationId, orderId } = await seed();
    await payments.capturePayment({ tenantId, locationId, orderId, amountMinor: 6000 });
    await expect(
      payments.capturePayment({ tenantId, locationId, orderId, amountMinor: 4001 })
    ).rejects.toBeInstanceOf(ConflictException);
    expect(await countPayments(orderId)).toBe(1);
    expect(await readOrder(orderId)).toMatchObject({ paidMinor: 6000, status: 'draft' });
  });

  it('rejects any payment on a closed order', async () => {
    const { tenantId, locationId, orderId } = await seed();
    await payments.capturePayment({ tenantId, locationId, orderId, amountMinor: 10000 });
    await expect(
      payments.capturePayment({ tenantId, locationId, orderId, amountMinor: 1 })
    ).rejects.toBeInstanceOf(ConflictException);
    expect(await countPayments(orderId)).toBe(1);
  });

  it('sync path (enforceRemaining false) records an overpayment instead of losing it', async () => {
    const { tenantId, locationId, orderId } = await seed();
    await payments.capturePayment({ tenantId, locationId, orderId, amountMinor: 10000 });
    await payments.capturePayment({
      tenantId,
      locationId,
      orderId,
      amountMinor: 500,
      enforceRemaining: false,
    });
    expect(await readOrder(orderId)).toMatchObject({ paidMinor: 10500, status: 'closed' });
    expect(await countPayments(orderId)).toBe(2);
  });

  it('voidPayment reverses paid and cash, audits, is idempotent', async () => {
    const { tenantId, locationId, orderId, cashSessionId } = await seed();
    const p = await payments.capturePayment({
      tenantId,
      locationId,
      orderId,
      amountMinor: 3000,
      methodType: 'cash',
      cashSessionId,
    });
    const voided = await payments.voidPayment(p.id, tenantId, { reason: 'Greška' });
    expect(voided.status).toBe('voided');
    await payments.voidPayment(p.id, tenantId, {});

    expect(await readOrder(orderId)).toMatchObject({ paidMinor: 0, status: 'draft' });
    const moves = await db
      .select()
      .from(schema.cashMovements)
      .where(eq(schema.cashMovements.cashSessionId, cashSessionId));
    expect(moves.map((m: any) => [m.type, m.amountMinor]).sort()).toEqual([
      ['refund', 3000],
      ['sale', 3000],
    ]);
    const audits = await db
      .select()
      .from(schema.auditLogs)
      .where(
        and(eq(schema.auditLogs.resourceId, p.id), eq(schema.auditLogs.action, 'payment.voided'))
      );
    expect(audits).toHaveLength(1);
    expect(audits[0]).toMatchObject({ tenantId, metadata: { reason: 'Greška' } });
  });

  it('voidPayment after close rolls back', async () => {
    const { tenantId, locationId, orderId } = await seed();
    const p = await payments.capturePayment({ tenantId, locationId, orderId, amountMinor: 10000 });
    await expect(payments.voidPayment(p.id, tenantId, {})).rejects.toBeInstanceOf(
      ConflictException
    );
    const [row] = await db.select().from(schema.payments).where(eq(schema.payments.id, p.id));
    expect(row.status).toBe('captured');
    expect(await readOrder(orderId)).toMatchObject({ paidMinor: 10000, status: 'closed' });
  });

  it('voidPayment of another tenant is NotFound', async () => {
    const a = await seed();
    const b = await seed();
    const p = await payments.capturePayment({
      tenantId: a.tenantId,
      locationId: a.locationId,
      orderId: a.orderId,
      amountMinor: 3000,
    });
    await expect(payments.voidPayment(p.id, b.tenantId, {})).rejects.toBeInstanceOf(
      NotFoundException
    );
    const [row] = await db.select().from(schema.payments).where(eq(schema.payments.id, p.id));
    expect(row.status).toBe('captured');
    expect(await readOrder(a.orderId)).toMatchObject({ paidMinor: 3000 });
  });

  describe('capture overpayment race', () => {
    beforeAll(() => requireRealConcurrency());

    it('two terminals paying the last 4000 → one wins', async () => {
      const { tenantId, locationId, orderId } = await seed();
      await payments.capturePayment({ tenantId, locationId, orderId, amountMinor: 6000 });
      const r = await Promise.allSettled(
        [4000, 4000].map((a) =>
          payments.capturePayment({ tenantId, locationId, orderId, amountMinor: a })
        )
      );
      expect(r.filter((x) => x.status === 'fulfilled')).toHaveLength(1);
      expect(await readOrder(orderId)).toMatchObject({ paidMinor: 10000, status: 'closed' });
      expect(await countPayments(orderId)).toBe(2);
    });

    // The case above is also stopped by `status <> 'closed'` (the winner closes
    // the order). Here neither share closes it alone, so only the balance
    // predicate can refuse the second one.
    it('two terminals each paying 3000 of the last 4000 → one wins, no overpayment', async () => {
      const { tenantId, locationId, orderId } = await seed();
      await payments.capturePayment({ tenantId, locationId, orderId, amountMinor: 6000 });
      const r = await Promise.allSettled(
        [3000, 3000].map((a) =>
          payments.capturePayment({ tenantId, locationId, orderId, amountMinor: a })
        )
      );
      expect(r.filter((x) => x.status === 'fulfilled')).toHaveLength(1);
      expect(await readOrder(orderId)).toMatchObject({ paidMinor: 9000, status: 'draft' });
      expect(await countPayments(orderId)).toBe(2);
    });
  });
});
