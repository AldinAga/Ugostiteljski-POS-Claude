import { eq } from 'drizzle-orm';
import * as schema from '../../src/database/schema';
import { CogsMarginService } from '../../src/modules/analytics/cogs-margin.service';
import { closePostgresTestDb, getPostgresTestDb } from './db';

/**
 * COGS margin report. Real SQL on purpose: the tenant predicates on the snapshot and reversal joins,
 * the closed/voided filters and the legacy detection are only evaluated by an engine.
 */
describe('COGS margin report (Postgres)', () => {
  let db: Awaited<ReturnType<typeof getPostgresTestDb>>;
  let svc: CogsMarginService;

  beforeAll(async () => {
    db = await getPostgresTestDb();
    svc = new CogsMarginService(db as any);
  });

  afterAll(async () => {
    await closePostgresTestDb();
  });

  async function tenantWorld() {
    const suffix = `cm-${crypto.randomUUID()}`;
    const [tenant] = await db
      .insert(schema.tenants)
      .values({ name: `T ${suffix}`, slug: suffix })
      .returning();
    const [le] = await db
      .insert(schema.legalEntities)
      .values({ tenantId: tenant!.id, name: `LE ${suffix}`, isDefault: true })
      .returning();
    const [location] = await db
      .insert(schema.locations)
      .values({ tenantId: tenant!.id, legalEntityId: le!.id, name: `L ${suffix}`, code: suffix })
      .returning();
    const tenantId = tenant!.id as string;
    const locationId = location!.id as string;

    const product = async (name: string) =>
      (
        await db
          .insert(schema.products)
          .values({ tenantId, name, sku: `${name}-${crypto.randomUUID()}`, basePriceMinor: 100 })
          .returning()
      )[0]!;

    const closedOrder = async (
      items: Array<{
        productId: string;
        name: string;
        revenue: number;
        status?: string;
        // undefined = no snapshot at all (legacy)
        cogs?: { status: string; minor: bigint | null; cashSessionId?: string | null };
      }>,
      o: { businessDate?: string; status?: string } = {}
    ) => {
      const [order] = await db
        .insert(schema.orders)
        .values({
          tenantId,
          locationId,
          orderNumber: Math.floor(Math.random() * 1_000_000_000),
          businessDate: o.businessDate ?? '2026-12-10',
          status: (o.status ?? 'closed') as any,
          totalMinor: 1000,
          paidMinor: 1000,
        } as any)
        .returning();
      const ids: string[] = [];
      for (const it of items) {
        const [oi] = await db
          .insert(schema.orderItems)
          .values({
            orderId: order!.id,
            productId: it.productId,
            productName: it.name,
            quantity: 1,
            lineTotalMinor: it.revenue,
            status: (it.status ?? 'served') as any,
          })
          .returning();
        ids.push(oi!.id);
        if (it.cogs) {
          await db.insert(schema.orderItemCogs).values({
            tenantId,
            locationId,
            orderId: order!.id,
            orderItemId: oi!.id,
            kind: 'sale',
            productId: it.productId,
            productName: it.name,
            quantitySold: 1,
            businessDate: o.businessDate ?? '2026-12-10',
            cashSessionId: it.cogs.cashSessionId ?? null,
            costStatus: it.cogs.status,
            cogsMinor: it.cogs.minor,
            occurredAt: new Date(),
          });
        }
      }
      return { orderId: order!.id as string, ids };
    };
    return { tenantId, locationId, product, closedOrder };
  }

  it('groups by product: costed + estimated + no_recipe + legacy, voided and open bills left out', async () => {
    const w = await tenantWorld();
    const gulas = await w.product('Gulas');
    const supa = await w.product('Supa');
    const stari = await w.product('Stari');
    await w.closedOrder([
      {
        productId: gulas.id,
        name: 'Gulas',
        revenue: 1000,
        cogs: { status: 'costed', minor: 300n },
      },
      {
        productId: gulas.id,
        name: 'Gulas',
        revenue: 500,
        cogs: { status: 'estimated', minor: 200n },
      },
      {
        productId: supa.id,
        name: 'Supa',
        revenue: 700,
        cogs: { status: 'no_recipe', minor: null },
      },
      { productId: stari.id, name: 'Stari', revenue: 400 },
      {
        productId: gulas.id,
        name: 'Gulas',
        revenue: 9999,
        status: 'voided',
        cogs: { status: 'costed', minor: 1n },
      },
    ]);
    await w.closedOrder(
      [
        {
          productId: gulas.id,
          name: 'Gulas',
          revenue: 8888,
          cogs: { status: 'costed', minor: 1n },
        },
      ],
      { status: 'open' }
    );

    const r = await svc.report({
      tenantId: w.tenantId,
      locationId: w.locationId,
      groupBy: 'product',
    });
    const by = Object.fromEntries(r.rows.map((x) => [x.groupLabel, x]));

    expect(by['Gulas']).toMatchObject({
      revenueMinor: '1500',
      cogsNetMinor: '500',
      marginMinor: '1000',
      marginPctBps: 6667,
      costStatus: 'estimated',
      estimatedShareBps: 3333,
    });
    expect(by['Supa']).toMatchObject({
      revenueMinor: '700',
      cogsNetMinor: null,
      marginMinor: null,
      marginPctBps: null,
      costStatus: 'no_recipe',
    });
    expect(by['Stari']).toMatchObject({
      cogsNetMinor: null,
      marginMinor: null,
      costStatus: 'legacy',
    });
    expect(r.coverage.items).toBe(4);
    expect(r.coverage.byStatus.legacy).toEqual({ items: 1, revenueMinor: '400' });
    expect(r.coverageWarning).toEqual({ itemsWithoutCost: 2, revenueWithoutCostShareBps: 4231 });
    expect(r.currency).toBe('RSD');
  });

  it('never reads another tenant: a foreign snapshot or reversal on the same item id changes nothing', async () => {
    const a = await tenantWorld();
    const b = await tenantWorld();
    const p = await a.product('Gulas');
    const { orderId, ids } = await a.closedOrder([
      { productId: p.id, name: 'Gulas', revenue: 1000, cogs: { status: 'costed', minor: 300n } },
    ]);
    // Tenant B writes a sale-looking header and a reversal that point at tenant A's item.
    const [foreignHeader] = await db
      .insert(schema.orderItemCogs)
      .values({
        tenantId: b.tenantId,
        locationId: b.locationId,
        orderId,
        orderItemId: ids[0]!,
        kind: 'sale',
        productName: 'X',
        quantitySold: 1,
        businessDate: '2026-12-10',
        costStatus: 'costed',
        cogsMinor: 999n,
        occurredAt: new Date(),
      })
      .returning();
    await db.insert(schema.orderItemCogs).values({
      tenantId: b.tenantId,
      locationId: b.locationId,
      orderId,
      orderItemId: ids[0]!,
      kind: 'reversal',
      reversesId: foreignHeader!.id,
      productName: 'X',
      quantitySold: -1,
      businessDate: '2026-12-10',
      costStatus: 'costed',
      cogsMinor: -999n,
      occurredAt: new Date(),
    });

    const r = await svc.report({
      tenantId: a.tenantId,
      locationId: a.locationId,
      groupBy: 'product',
    });
    expect(r.rows).toHaveLength(1);
    expect(r.rows[0]).toMatchObject({
      revenueMinor: '1000',
      cogsNetMinor: '300',
      marginMinor: '700',
    });

    // And tenant B asking for tenant A's location sees nothing of it.
    const other = await svc.report({
      tenantId: b.tenantId,
      locationId: a.locationId,
      groupBy: 'product',
    });
    expect(other.rows).toEqual([]);
  });

  it('products default to written_off and the CHECK refuses any other disposition', async () => {
    const w = await tenantWorld();
    const p = await w.product('Gulas');
    expect(p.refundDisposition).toBe('written_off');
    const bad = await db
      .update(schema.products)
      .set({ refundDisposition: 'thrown_away' })
      .where(eq(schema.products.id, p.id))
      .then(
        () => null,
        (e: unknown) => e
      );
    expect(bad).not.toBeNull();
    await db
      .update(schema.products)
      .set({ refundDisposition: 'restocked' })
      .where(eq(schema.products.id, p.id));
  });

  it.each([
    ['restocked', '0', '0'],
    ['written_off', '0', '300'],
  ] as const)(
    'a storno (%s) removes the item from revenue; margin is never the full revenue',
    async (disposition, revenue, cogs) => {
      const w = await tenantWorld();
      const p = await w.product('Gulas');
      const { orderId, ids } = await w.closedOrder([
        { productId: p.id, name: 'Gulas', revenue: 1000, cogs: { status: 'costed', minor: 300n } },
        { productId: p.id, name: 'Gulas', revenue: 500, cogs: { status: 'costed', minor: 100n } },
      ]);
      const header = (
        await db
          .select()
          .from(schema.orderItemCogs)
          .where(eq(schema.orderItemCogs.orderItemId, ids[0]!))
      )[0]!;
      await db.insert(schema.orderItemCogs).values({
        tenantId: w.tenantId,
        locationId: w.locationId,
        orderId,
        orderItemId: ids[0]!,
        kind: 'reversal',
        reversesId: header.id,
        disposition,
        productName: 'Gulas',
        quantitySold: -1,
        businessDate: '2026-12-10',
        costStatus: 'costed',
        cogsMinor: -300n,
        occurredAt: new Date(),
      });
      const r = await svc.report({
        tenantId: w.tenantId,
        locationId: w.locationId,
        groupBy: 'product',
      });
      // The unreversed item (500 / 100) stays; the reversed one (1000 / 300) changes by disposition.
      const expRevenue = 500 + Number(revenue);
      const expCogs = 100 + Number(cogs);
      expect(r.rows[0]).toMatchObject({
        revenueMinor: String(expRevenue),
        cogsNetMinor: String(expCogs),
        marginMinor: String(expRevenue - expCogs),
      });
      expect(r.refunded).toEqual({ items: 1, revenueMinor: '1000' });
    }
  );

  it('a bill that is only a storno has revenue 0 and a negative margin when written off', async () => {
    const w = await tenantWorld();
    const p = await w.product('Gulas');
    const { orderId, ids } = await w.closedOrder([
      { productId: p.id, name: 'Gulas', revenue: 1000, cogs: { status: 'costed', minor: 400n } },
    ]);
    const header = (
      await db
        .select()
        .from(schema.orderItemCogs)
        .where(eq(schema.orderItemCogs.orderItemId, ids[0]!))
    )[0]!;
    await db.insert(schema.orderItemCogs).values({
      tenantId: w.tenantId,
      locationId: w.locationId,
      orderId,
      orderItemId: ids[0]!,
      kind: 'reversal',
      reversesId: header.id,
      disposition: 'written_off',
      productName: 'Gulas',
      quantitySold: -1,
      businessDate: '2026-12-10',
      costStatus: 'costed',
      cogsMinor: -400n,
      occurredAt: new Date(),
    });
    const r = await svc.report({
      tenantId: w.tenantId,
      locationId: w.locationId,
      groupBy: 'product',
    });
    expect(r.rows[0]).toMatchObject({
      revenueMinor: '0',
      cogsNetMinor: '400',
      marginMinor: '-400',
      marginPctBps: null,
    });
  });

  it('groups by period and respects the from/to business dates', async () => {
    const w = await tenantWorld();
    const p = await w.product('Gulas');
    const c = { status: 'costed', minor: 100n };
    await w.closedOrder([{ productId: p.id, name: 'G', revenue: 300, cogs: c }], {
      businessDate: '2026-12-09',
    });
    await w.closedOrder([{ productId: p.id, name: 'G', revenue: 400, cogs: c }], {
      businessDate: '2026-12-10',
    });
    await w.closedOrder([{ productId: p.id, name: 'G', revenue: 500, cogs: c }], {
      businessDate: '2026-12-11',
    });

    const all = await svc.report({
      tenantId: w.tenantId,
      locationId: w.locationId,
      groupBy: 'period',
    });
    expect(all.rows.map((x) => [x.groupKey, x.revenueMinor])).toEqual([
      ['2026-12-09', '300'],
      ['2026-12-10', '400'],
      ['2026-12-11', '500'],
    ]);
    const ranged = await svc.report({
      tenantId: w.tenantId,
      locationId: w.locationId,
      groupBy: 'period',
      from: '2026-12-10',
      to: '2026-12-10',
    });
    expect(ranged.rows.map((x) => x.groupKey)).toEqual(['2026-12-10']);
  });

  it('groups by cash session, with a bucket for items without a session, and by location', async () => {
    const w = await tenantWorld();
    const p = await w.product('Gulas');
    const sessionId = crypto.randomUUID();
    await w.closedOrder([
      {
        productId: p.id,
        name: 'G',
        revenue: 300,
        cogs: { status: 'costed', minor: 100n, cashSessionId: sessionId },
      },
      { productId: p.id, name: 'G', revenue: 200, cogs: { status: 'costed', minor: 50n } },
    ]);
    const bySession = await svc.report({
      tenantId: w.tenantId,
      locationId: w.locationId,
      groupBy: 'cash-session',
    });
    const keyed = Object.fromEntries(bySession.rows.map((x) => [x.groupKey, x.revenueMinor]));
    expect(keyed).toEqual({ [sessionId]: '300', none: '200' });

    const byLoc = await svc.report({
      tenantId: w.tenantId,
      locationId: w.locationId,
      groupBy: 'location',
    });
    expect(byLoc.rows).toHaveLength(1);
    expect(byLoc.rows[0]).toMatchObject({ groupKey: w.locationId, revenueMinor: '500' });
  });
});
