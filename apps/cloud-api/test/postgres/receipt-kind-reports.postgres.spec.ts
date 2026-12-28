import { eq } from 'drizzle-orm';
import * as schema from '../../src/database/schema';
import { AnalyticsService } from '../../src/modules/analytics/analytics.service';
import { closePostgresTestDb, getPostgresTestDb } from './db';

/**
 * Owner decision: a training bill is outside turnover and VAT; a non_fiscal bill (not a taxpayer,
 * outside training) is turnover but shown on its own and carries no fiscal VAT; fiscal is as before.
 * Real SQL over one day with one bill of each kind.
 */
describe('Reports by receiptKind (real Postgres)', () => {
  let db: Awaited<ReturnType<typeof getPostgresTestDb>>;
  beforeAll(async () => {
    db = await getPostgresTestDb();
  });
  afterAll(async () => {
    await closePostgresTestDb();
  });

  const DAY = '2026-12-20';

  async function seed() {
    const suffix = `rk-${Date.now()}-${Math.random().toString(36).slice(2)}`;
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
    const bill = async (n: number, kind: string, amount: number, tax: number, name: string) => {
      const [order] = await db
        .insert(schema.orders)
        .values({
          tenantId: tenant.id,
          locationId: loc.id,
          orderNumber: n,
          businessDate: DAY,
          status: 'closed',
          receiptKind: kind,
          totalMinor: amount,
          taxMinor: tax,
        })
        .returning();
      await db.insert(schema.orderItems).values({
        orderId: order.id,
        productName: name,
        quantity: 1,
        unitPriceMinor: amount,
        lineTotalMinor: amount,
        status: 'served',
      });
      await db.insert(schema.payments).values({
        tenantId: tenant.id,
        locationId: loc.id,
        orderId: order.id,
        methodType: 'cash',
        status: 'captured',
        amountMinor: amount,
      });
    };
    await bill(1, 'fiscal', 12000, 2000, 'Fiskalno');
    await bill(2, 'training', 5000, 833, 'Obuka');
    await bill(3, 'non_fiscal', 3000, 500, 'Nefiskalno');
    return { tenantId: tenant.id as string, locationId: loc.id as string };
  }

  it('daily sales: training is out, non_fiscal is turnover but not fiscal VAT, and shown on its own', async () => {
    const s = await seed();
    const rows = await new AnalyticsService(db).dailySales({ ...s, from: DAY, to: DAY });
    expect(rows).toEqual([
      {
        businessDate: DAY,
        orderCount: 2,
        grossRevenueMinor: 15000,
        nonFiscalRevenueMinor: 3000,
        nonFiscalOrderCount: 1,
        taxMinor: 2000,
        discountMinor: 0,
        tipMinor: 0,
      },
    ]);
  });

  it('payments by method and sales by item leave training out and keep non_fiscal', async () => {
    const s = await seed();
    const svc = new AnalyticsService(db);
    const methods = await svc.paymentsByMethod({ ...s, from: DAY, to: DAY });
    expect(methods).toEqual([{ methodType: 'cash', paymentCount: 2, amountMinor: 15000 }]);
    const items = await svc.salesByItem({ ...s, from: DAY, to: DAY });
    expect(items.map((i) => i.productName).sort()).toEqual(['Fiskalno', 'Nefiskalno']);
  });

  it('a location with only a training bill has no turnover at all', async () => {
    const s = await seed();
    await db
      .update(schema.orders)
      .set({ receiptKind: 'training' })
      .where(eq(schema.orders.tenantId, s.tenantId));
    expect(await new AnalyticsService(db).dailySales({ ...s, from: DAY, to: DAY })).toEqual([]);
  });
});
