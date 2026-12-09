import { BadRequestException, ConflictException } from '@nestjs/common';
import { eq } from 'drizzle-orm';
import * as schema from '../../src/database/schema';
import { OrderService } from '../../src/modules/orders/order.service';
import { PaymentService } from '../../src/modules/payments/payment.service';
import { closePostgresTestDb, getPostgresTestDb } from './db';

/**
 * Client-supplied ids (order id, item id, employeeId, paymentMethodId) must never reach
 * another tenant's row. Every case asks tenant A to use an id that belongs to tenant B —
 * an id that really exists, so a deleted predicate would find it and the test would fail.
 */
describe('Orders/payments: foreign client ids — real SQL', () => {
  let db: Awaited<ReturnType<typeof getPostgresTestDb>>;
  let orders: OrderService;
  let payments: PaymentService;

  interface Seeded {
    tenantId: string;
    locationId: string;
    employeeId: string;
    paymentMethodId: string;
    orderId: string;
  }
  let a: Seeded;
  let b: Seeded;

  async function seed(label: string): Promise<Seeded> {
    const suffix = `${label}-${Date.now()}`;
    const [tenant] = await db
      .insert(schema.tenants)
      .values({ name: `Tenant ${label}`, slug: `fid-${suffix}` })
      .returning();
    const [le] = await db
      .insert(schema.legalEntities)
      .values({ tenantId: tenant.id, name: `LE ${label}`, isDefault: true })
      .returning();
    const [location] = await db
      .insert(schema.locations)
      .values({
        tenantId: tenant.id,
        legalEntityId: le.id,
        name: `Location ${label}`,
        code: `fid-${suffix}`,
      })
      .returning();
    const [employee] = await db
      .insert(schema.employees)
      .values({
        tenantId: tenant.id,
        locationId: location.id,
        firstName: 'Emp',
        lastName: label,
        email: `fid-${suffix}@example.test`,
        employeeCode: `fid-${suffix}`,
      })
      .returning();
    const [method] = await db
      .insert(schema.paymentMethods)
      .values({ tenantId: tenant.id, code: `cash-${suffix}`, name: 'Gotovina' })
      .returning();
    const order = await orders.create({ tenantId: tenant.id, locationId: location.id });
    return {
      tenantId: tenant.id,
      locationId: location.id,
      employeeId: employee.id,
      paymentMethodId: method.id,
      orderId: order.id,
    };
  }

  const itemOpts = (tenantId: string) => ({ tenantId, priceSource: 'caller' }) as const;

  beforeAll(async () => {
    db = await getPostgresTestDb();
    orders = new OrderService(db);
    payments = new PaymentService(db);
    a = await seed('a');
    b = await seed('b');
  }, 300_000);

  afterAll(async () => {
    await closePostgresTestDb();
  });

  describe('create with a client-supplied order id', () => {
    it('rejects an id that belongs to another tenant and does not return that row', async () => {
      const result = orders.create({
        id: b.orderId,
        tenantId: a.tenantId,
        locationId: a.locationId,
      });
      await expect(result).rejects.toBeInstanceOf(ConflictException);

      const [row] = await db.select().from(schema.orders).where(eq(schema.orders.id, b.orderId));
      expect(row.tenantId).toBe(b.tenantId);
    });

    it('is still idempotent for the same tenant and location', async () => {
      const again = await orders.create({
        id: a.orderId,
        tenantId: a.tenantId,
        locationId: a.locationId,
      });
      expect(again.id).toBe(a.orderId);
    });

    it('rejects the same tenant but a different location', async () => {
      const [other] = await db
        .insert(schema.locations)
        .values({
          tenantId: a.tenantId,
          legalEntityId: (
            await db
              .select()
              .from(schema.legalEntities)
              .where(eq(schema.legalEntities.tenantId, a.tenantId))
          )[0].id,
          name: 'Druga lokacija',
          code: `fid-other-${Date.now()}`,
        })
        .returning();
      await expect(
        orders.create({ id: a.orderId, tenantId: a.tenantId, locationId: other.id })
      ).rejects.toBeInstanceOf(ConflictException);
    });

    it('rejects an employeeId from another tenant and writes no order', async () => {
      const id = crypto.randomUUID();
      await expect(
        orders.create({
          id,
          tenantId: a.tenantId,
          locationId: a.locationId,
          employeeId: b.employeeId,
        })
      ).rejects.toBeInstanceOf(BadRequestException);
      const rows = await db.select().from(schema.orders).where(eq(schema.orders.id, id));
      expect(rows).toHaveLength(0);
    });

    it('accepts the tenant own employeeId', async () => {
      const order = await orders.create({
        tenantId: a.tenantId,
        locationId: a.locationId,
        employeeId: a.employeeId,
      });
      expect(order.employeeId).toBe(a.employeeId);
    });
  });

  describe('addItem with a client-supplied item id', () => {
    it('does not treat another tenant item id as an idempotent no-op', async () => {
      const foreignItemId = crypto.randomUUID();
      await orders.addItem(
        b.orderId,
        { id: foreignItemId, productName: 'Tuđe', quantity: 1, unitPriceMinor: 100 },
        itemOpts(b.tenantId)
      );

      await expect(
        orders.addItem(
          a.orderId,
          { id: foreignItemId, productName: 'Moje', quantity: 1, unitPriceMinor: 100 },
          itemOpts(a.tenantId)
        )
      ).rejects.toBeInstanceOf(ConflictException);

      const items = await db
        .select()
        .from(schema.orderItems)
        .where(eq(schema.orderItems.orderId, a.orderId));
      expect(items).toHaveLength(0);
    });

    it('is still a no-op for a replay on the same order', async () => {
      const itemId = crypto.randomUUID();
      const input = { id: itemId, productName: 'Pivo', quantity: 1, unitPriceMinor: 200 };
      await orders.addItem(a.orderId, input, itemOpts(a.tenantId));
      await orders.addItem(a.orderId, input, itemOpts(a.tenantId));
      const rows = await db
        .select()
        .from(schema.orderItems)
        .where(eq(schema.orderItems.id, itemId));
      expect(rows).toHaveLength(1);
    });
  });

  describe('capturePayment with a client-supplied paymentMethodId', () => {
    it('rejects a payment method from another tenant and writes no payment', async () => {
      const id = crypto.randomUUID();
      await expect(
        payments.capturePayment({
          id,
          tenantId: a.tenantId,
          locationId: a.locationId,
          orderId: a.orderId,
          paymentMethodId: b.paymentMethodId,
          amountMinor: 100,
        })
      ).rejects.toBeInstanceOf(BadRequestException);
      const rows = await db.select().from(schema.payments).where(eq(schema.payments.id, id));
      expect(rows).toHaveLength(0);
    });

    it('accepts the tenant own payment method', async () => {
      const payment = await payments.capturePayment({
        tenantId: a.tenantId,
        locationId: a.locationId,
        orderId: a.orderId,
        paymentMethodId: a.paymentMethodId,
        amountMinor: 100,
        enforceRemaining: false,
      });
      expect(payment).toBeDefined();
    });
  });
});
