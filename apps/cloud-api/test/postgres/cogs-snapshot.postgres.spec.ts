import { and, asc, eq } from 'drizzle-orm';
import * as schema from '../../src/database/schema';
import { InventoryService } from '../../src/modules/inventory/inventory.service';
import { closeOrderIfFullyPaid } from '../../src/modules/orders/close-order';
import { closePostgresTestDb, getPostgresTestDb } from './db';

/**
 * COGS snapshot on bill close (PR 2). Real SQL on purpose: the claim index, the RETURNING-based
 * price and every tenant predicate are only evaluated by an engine, never by a fake-DB harness.
 */
describe('COGS snapshot on close (Postgres)', () => {
  let db: Awaited<ReturnType<typeof getPostgresTestDb>>;
  let inventory: InventoryService;

  beforeAll(async () => {
    db = await getPostgresTestDb();
    inventory = new InventoryService(db as any, undefined as any);
  });

  afterAll(async () => {
    await closePostgresTestDb();
  });

  async function world(opts: { warehouses?: number } = {}) {
    const suffix = `cs-${crypto.randomUUID()}`;
    const [tenant] = await db
      .insert(schema.tenants)
      .values({ name: `T ${suffix}`, slug: suffix })
      .returning();
    const [le] = await db
      .insert(schema.legalEntities)
      .values({ tenantId: tenant.id, name: `LE ${suffix}`, isDefault: true })
      .returning();
    const [location] = await db
      .insert(schema.locations)
      .values({ tenantId: tenant.id, legalEntityId: le.id, name: `L ${suffix}`, code: suffix })
      .returning();
    const warehouseIds: string[] = [];
    for (let i = 0; i < (opts.warehouses ?? 1); i++) {
      const [w] = await db
        .insert(schema.warehouses)
        .values({
          tenantId: tenant.id,
          locationId: location.id,
          name: `W${i}`,
          code: `${suffix}-${i}`,
        })
        .returning();
      warehouseIds.push(w.id);
    }
    const unit = async (code: string, extra: Record<string, unknown> = {}) =>
      (
        await db
          .insert(schema.unitsOfMeasure)
          .values({
            tenantId: tenant.id,
            code: `${code}-${suffix}`,
            name: code,
            abbreviation: code,
            ...extra,
          } as any)
          .returning()
      )[0]!;
    const kg = await unit('kg', { type: 'weight', isBaseUnit: true });
    const g = await unit('g', {
      type: 'weight',
      baseUnitId: kg.id,
      conversionFactorToBase: '0.001',
    });
    const liter = await unit('l', { type: 'volume', isBaseUnit: true });
    const w = { tenantId: tenant.id, locationId: location.id, warehouseIds, kg, g, liter, suffix };

    const ingredient = async (
      name: string,
      o: {
        unitId?: string;
        defaultCostMinor?: number;
        level?: { qty: string; avgMicro: bigint; whIdx?: number };
        tenantId?: string;
      } = {}
    ) => {
      const [ip] = await db
        .insert(schema.inventoryProducts)
        .values({
          tenantId: o.tenantId ?? w.tenantId,
          unitOfMeasureId: o.unitId ?? kg.id,
          name,
          sku: `${name}-${crypto.randomUUID()}`,
          defaultCostMinor: o.defaultCostMinor ?? 0,
        })
        .returning();
      if (o.level) {
        await db.insert(schema.inventoryLevels).values({
          tenantId: w.tenantId,
          warehouseId: warehouseIds[o.level.whIdx ?? 0]!,
          inventoryProductId: ip.id,
          quantityOnHand: o.level.qty,
          averageCostMinor: Number((o.level.avgMicro + 500_000n) / 1_000_000n),
          averageCostMicro: o.level.avgMicro,
        });
      }
      return ip;
    };
    const product = async (
      name: string,
      recipe: Array<{ ing: { id: string }; qpu: string; unitId?: string | null; tenantId?: string }>
    ) => {
      const [p] = await db
        .insert(schema.products)
        .values({
          tenantId: w.tenantId,
          name,
          sku: `${name}-${crypto.randomUUID()}`,
          basePriceMinor: 100,
        })
        .returning();
      for (const r of recipe) {
        await db.insert(schema.productIngredients).values({
          tenantId: r.tenantId ?? w.tenantId,
          productId: p.id,
          inventoryProductId: r.ing.id,
          quantityPerUnit: r.qpu,
          unitOfMeasureId: r.unitId === undefined ? kg.id : r.unitId,
        });
      }
      return p;
    };
    const order = async (
      items: Array<{ productId: string | null; qty: number; status?: string }>,
      payments: Array<{ cashSessionId: string | null; capturedAt: Date }> = []
    ) => {
      const [o] = await db
        .insert(schema.orders)
        .values({
          tenantId: w.tenantId,
          locationId: w.locationId,
          orderNumber: Math.floor(Math.random() * 1_000_000_000),
          businessDate: '2026-12-10',
          status: 'open',
          totalMinor: 1000,
          paidMinor: 1000,
        } as any)
        .returning();
      const itemIds: string[] = [];
      for (const it of items) {
        const [row] = await db
          .insert(schema.orderItems)
          .values({
            orderId: o.id,
            productId: it.productId,
            productName: 'Stavka',
            quantity: it.qty,
            lineTotalMinor: 500,
            status: (it.status ?? 'pending') as any,
          })
          .returning();
        itemIds.push(row.id);
      }
      for (const p of payments) {
        await db.insert(schema.payments).values({
          tenantId: w.tenantId,
          locationId: w.locationId,
          orderId: o.id,
          amountMinor: 500,
          status: 'captured',
          cashSessionId: p.cashSessionId,
          capturedAt: p.capturedAt,
        });
      }
      return { orderId: o.id as string, itemIds };
    };
    return { ...w, ingredient, product, order };
  }

  type World = Awaited<ReturnType<typeof world>>;

  const close = (w: World, orderId: string) =>
    db.transaction((tx) => closeOrderIfFullyPaid(tx, { orderId, tenantId: w.tenantId, inventory }));
  const consume = (w: World, orderId: string) =>
    db.transaction((tx) =>
      inventory.consumeForOrder(tx, {
        tenantId: w.tenantId,
        orderId,
        locationId: w.locationId,
      })
    );
  const headers = (tenantId: string, orderId: string) =>
    db
      .select()
      .from(schema.orderItemCogs)
      .where(
        and(eq(schema.orderItemCogs.tenantId, tenantId), eq(schema.orderItemCogs.orderId, orderId))
      )
      .orderBy(asc(schema.orderItemCogs.orderItemId));
  const lines = (cogsId: string) =>
    db.select().from(schema.orderItemCogsLines).where(eq(schema.orderItemCogsLines.cogsId, cogsId));
  const level = async (w: World, ingId: string) =>
    (
      await db
        .select()
        .from(schema.inventoryLevels)
        .where(
          and(
            eq(schema.inventoryLevels.tenantId, w.tenantId),
            eq(schema.inventoryLevels.inventoryProductId, ingId)
          )
        )
    )[0]!;

  it('freezes cost at the average, keeps sub-minor prices and ignores later recipe/standard-cost edits', async () => {
    const w = await world();
    // Coffee beans in grams-as-base-unit semantics: 0.4 minor per kg-unit... use 0.4 minor per unit.
    const beans = await w.ingredient('Kafa', {
      defaultCostMinor: 999,
      level: { qty: '100', avgMicro: 400_000n },
    });
    const espresso = await w.product('Espresso', [{ ing: beans, qpu: '10' }]);
    const { orderId } = await w.order([{ productId: espresso.id, qty: 1 }]);

    await close(w, orderId);

    const [h] = await headers(w.tenantId, orderId);
    // 10 units * 0.4 minor = 4 minor. With integer minor prices (0 * 10) this would be 0.
    expect(h).toMatchObject({ costStatus: 'costed', cogsMinor: 4n, kind: 'sale' });
    expect(h!.cashSessionId).toBeNull();
    const [l] = await lines(h!.id);
    expect(l).toMatchObject({
      costBasis: 'average',
      unitCostMicro: 400_000n,
      costMicro: 4_000_000n,
    });
    expect(Number(l!.quantityConsumed)).toBe(10);
    expect((await level(w, beans.id)).quantityOnHand).toBe('90.000000');

    // History must not move when the recipe or the standard cost change afterwards.
    await db
      .update(schema.inventoryProducts)
      .set({ defaultCostMinor: 5000 })
      .where(eq(schema.inventoryProducts.id, beans.id));
    await db
      .update(schema.productIngredients)
      .set({ quantityPerUnit: '99' })
      .where(eq(schema.productIngredients.productId, espresso.id));
    const [after] = await headers(w.tenantId, orderId);
    expect(after!.cogsMinor).toBe(4n);
    expect((await lines(h!.id))[0]!.costMicro).toBe(4_000_000n);
  });

  it('is idempotent: a second consume or a second close neither deducts nor snapshots again', async () => {
    const w = await world();
    const ing = await w.ingredient('Mleko', { level: { qty: '50', avgMicro: 2_000_000n } });
    const p = await w.product('Latte', [{ ing, qpu: '2' }]);
    const { orderId } = await w.order([{ productId: p.id, qty: 1 }]);

    expect(await close(w, orderId)).not.toBeNull();
    expect(await close(w, orderId)).toBeNull();
    await consume(w, orderId);
    await consume(w, orderId);

    expect(await headers(w.tenantId, orderId)).toHaveLength(1);
    expect((await level(w, ing.id)).quantityOnHand).toBe('48.000000');
    const moves = await db
      .select()
      .from(schema.inventoryMovements)
      .where(eq(schema.inventoryMovements.referenceId, orderId));
    expect(moves).toHaveLength(1);
  });

  it('stores NULL, never 0, for no recipe, no price and no warehouse, and says why', async () => {
    const w = await world();
    const free = await w.ingredient('Bez cene', { defaultCostMinor: 0 });
    const noPrice = await w.product('Bez cene proizvod', [{ ing: free, qpu: '1' }]);
    const { orderId } = await w.order([
      { productId: null, qty: 1 },
      { productId: noPrice.id, qty: 1 },
    ]);
    await close(w, orderId);
    const hs = await headers(w.tenantId, orderId);
    expect(hs.map((h) => [h.costStatus, h.cogsMinor]).sort()).toEqual(
      [
        ['no_recipe', null],
        ['ingredient_without_cost', null],
      ].sort()
    );
    const priced = hs.find((h) => h.costStatus === 'ingredient_without_cost')!;
    expect((await lines(priced.id))[0]).toMatchObject({
      costBasis: 'none',
      unitCostMicro: null,
      costMicro: null,
    });

    // Two active warehouses on the location: ambiguous, so never "the first one".
    const two = await world({ warehouses: 2 });
    const ing = await two.ingredient('Šećer', { defaultCostMinor: 10 });
    const p = await two.product('Kafa', [{ ing, qpu: '1' }]);
    const o2 = await two.order([{ productId: p.id, qty: 1 }]);
    await close(two, o2.orderId);
    const [h2] = await headers(two.tenantId, o2.orderId);
    expect(h2).toMatchObject({ costStatus: 'no_warehouse', cogsMinor: null });
    expect(await lines(h2!.id)).toHaveLength(0);
    const moves = await db
      .select()
      .from(schema.inventoryMovements)
      .where(eq(schema.inventoryMovements.referenceId, o2.orderId));
    expect(moves).toHaveLength(0);

    // No warehouse at all behaves the same.
    const none = await world({ warehouses: 0 });
    const ing3 = await none.ingredient('Čaj', { defaultCostMinor: 10 });
    const p3 = await none.product('Čaj', [{ ing: ing3, qpu: '1' }]);
    const o3 = await none.order([{ productId: p3.id, qty: 1 }]);
    await close(none, o3.orderId);
    expect((await headers(none.tenantId, o3.orderId))[0]!.costStatus).toBe('no_warehouse');
  });

  it('converts recipe units (g into a kg ingredient) and refuses an unrelated unit', async () => {
    const w = await world();
    const flour = await w.ingredient('Brašno', {
      unitId: w.kg.id,
      level: { qty: '10', avgMicro: 200_000_000n }, // 200 minor per kg
    });
    const bread = await w.product('Hleb', [{ ing: flour, qpu: '250', unitId: w.g.id }]);
    const wrong = await w.product('Pogrešna jedinica', [
      { ing: flour, qpu: '1', unitId: w.liter.id },
    ]);
    const { orderId, itemIds } = await w.order([
      { productId: bread.id, qty: 2 },
      { productId: wrong.id, qty: 1 },
    ]);
    await close(w, orderId);

    const hs = await headers(w.tenantId, orderId);
    const good = hs.find((h) => h.productId === bread.id)!;
    const [gl] = await lines(good.id);
    // 250 g * 2 = 0.5 kg, at 200 minor per kg = 100 minor.
    expect(Number(gl!.quantityConsumed)).toBe(0.5);
    expect(good).toMatchObject({ costStatus: 'costed', cogsMinor: 100n });
    expect(Number((await level(w, flour.id)).quantityOnHand)).toBe(9.5);

    const bad = hs.find((h) => h.productId === wrong.id)!;
    expect(bad).toMatchObject({ costStatus: 'ingredient_without_cost', cogsMinor: null });
    expect((await lines(bad.id))[0]).toMatchObject({
      costBasis: 'unit_mismatch',
      movementId: null,
    });
    // The mismatch line deducted nothing: only the bread moved stock.
    expect(Number((await level(w, flour.id)).quantityOnHand)).toBe(9.5);
    expect(itemIds).toHaveLength(2);
  });

  it('marks estimates: negative stock keeps the last average, a brand-new level uses the standard cost', async () => {
    const w = await world();
    const low = await w.ingredient('Malo', {
      defaultCostMinor: 7,
      level: { qty: '1', avgMicro: 3_000_000n },
    });
    const fresh = await w.ingredient('Novo', { defaultCostMinor: 20 });
    const p = await w.product('Combo', [
      { ing: low, qpu: '3' },
      { ing: fresh, qpu: '1' },
    ]);
    const { orderId } = await w.order([{ productId: p.id, qty: 1 }]);
    await close(w, orderId);

    const [h] = await headers(w.tenantId, orderId);
    expect(h!.costStatus).toBe('estimated');
    const ls = await lines(h!.id);
    expect(ls.map((l) => l.costBasis).sort()).toEqual([
      'average_negative_stock',
      'standard_fallback',
    ]);
    // 3 * 3 minor + 1 * 20 minor
    expect(h!.cogsMinor).toBe(29n);
    expect(Number((await level(w, low.id)).quantityOnHand)).toBe(-2);
  });

  it('files the bill under the cash session of the closing (last captured) payment', async () => {
    const w = await world();
    const ing = await w.ingredient('Pivo', { level: { qty: '10', avgMicro: 1_000_000n } });
    const p = await w.product('Pivo 0.5', [{ ing, qpu: '1' }]);
    const early = crypto.randomUUID();
    const closing = crypto.randomUUID();
    const { orderId } = await w.order(
      [{ productId: p.id, qty: 1 }],
      [
        { cashSessionId: early, capturedAt: new Date('2026-12-10T10:00:00Z') },
        { cashSessionId: closing, capturedAt: new Date('2026-12-10T11:00:00Z') },
      ]
    );
    await close(w, orderId);
    expect((await headers(w.tenantId, orderId))[0]!.cashSessionId).toBe(closing);
  });

  it('skips voided items and never reads another tenant: foreign order, foreign recipe rows', async () => {
    const w = await world();
    const ing = await w.ingredient('Rakija', { level: { qty: '10', avgMicro: 5_000_000n } });
    const p = await w.product('Rakija 0.03', [{ ing, qpu: '1' }]);
    const { orderId } = await w.order([
      { productId: p.id, qty: 1 },
      { productId: p.id, qty: 1, status: 'voided' },
    ]);

    // Another tenant calling consume for this order's id must find nothing and write nothing.
    const other = await world();
    await db.transaction((tx) =>
      inventory.consumeForOrder(tx, {
        tenantId: other.tenantId,
        orderId,
        locationId: other.locationId,
      })
    );
    // By order id only: a header written under the CALLER's tenant would not show up under w's.
    expect(
      await db.select().from(schema.orderItemCogs).where(eq(schema.orderItemCogs.orderId, orderId))
    ).toHaveLength(0);
    expect(Number((await level(w, ing.id)).quantityOnHand)).toBe(10);

    // A recipe row that belongs to a different tenant (poisoned data) is not used.
    const victim = await world();
    const foreignIng = await victim.ingredient('Tuđe', { defaultCostMinor: 50 });
    const poisoned = await w.product('Otrovan', [
      { ing: foreignIng, qpu: '1', tenantId: victim.tenantId },
    ]);
    const po = await w.order([{ productId: poisoned.id, qty: 1 }]);
    await close(w, po.orderId);
    expect((await headers(w.tenantId, po.orderId))[0]!.costStatus).toBe('no_recipe');
    expect(
      await db
        .select()
        .from(schema.inventoryLevels)
        .where(eq(schema.inventoryLevels.inventoryProductId, foreignIng.id))
    ).toHaveLength(0);

    await close(w, orderId);
    const hs = await headers(w.tenantId, orderId);
    expect(hs).toHaveLength(1); // the voided item was never sold
    expect(hs[0]!.tenantId).toBe(w.tenantId);
  });

  describe('weighted average in micro (applyLevelDelta)', () => {
    it('keeps micro as the source of truth and derives minor from it', async () => {
      const w = await world();
      const ing = await w.ingredient('Prosek');
      const svc = inventory as any;
      const receive = (delta: number, costMinor: number) =>
        db.transaction((tx) =>
          svc.applyLevelDelta(tx, {
            tenantId: w.tenantId,
            inventoryProductId: ing.id,
            warehouseId: w.warehouseIds[0],
            delta,
            costMinor,
          })
        );
      await receive(10, 100);
      await receive(10, 151);
      let lv = await level(w, ing.id);
      expect(lv.averageCostMicro).toBe(125_500_000n);
      expect(lv.averageCostMinor).toBe(126);
      // An outgoing movement must not touch the average.
      await receive(-5, 9999);
      lv = await level(w, ing.id);
      expect(lv.averageCostMicro).toBe(125_500_000n);
    });

    it('does not trust a stale micro left by code that only wrote minor', async () => {
      const w = await world();
      const ing = await w.ingredient('Stari', {
        level: { qty: '10', avgMicro: 100_000_000n },
      });
      // Simulate the pre-change writer: minor moved, micro did not.
      await db
        .update(schema.inventoryLevels)
        .set({ averageCostMinor: 300 })
        .where(eq(schema.inventoryLevels.inventoryProductId, ing.id));
      const p = await w.product('Stari proizvod', [{ ing, qpu: '1' }]);
      const { orderId } = await w.order([{ productId: p.id, qty: 1 }]);
      await close(w, orderId);
      expect((await headers(w.tenantId, orderId))[0]!.cogsMinor).toBe(300n);
    });
  });
});
