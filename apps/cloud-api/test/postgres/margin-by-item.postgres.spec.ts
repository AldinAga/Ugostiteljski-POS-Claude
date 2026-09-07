import * as schema from '../../src/database/schema';
import { AnalyticsService } from '../../src/modules/analytics/analytics.service';
import { closePostgresTestDb, getPostgresTestDb } from './db';

/**
 * Real-Postgres cover for `AnalyticsService.marginByItem`.
 *
 * The branch logic — costed, no-recipe, uncosted-ingredient, coverage
 * accounting — is covered against the fake store in analytics.service.spec.ts,
 * and that is the right place for it: it is pure once the rows are in hand.
 *
 * WHAT ONLY A REAL DATABASE CAN PROVE, AND WHY IT IS HERE:
 *
 * 1. The recipe query's joins and grouping. `product_ingredients` joins
 *    `inventory_products`, one row per ingredient, and those rows have to land
 *    on the right product. The fake harness returns a fixture list and never
 *    executes a join, so a query that cross-joined every ingredient onto every
 *    product would pass there.
 *
 * 2. Tenant scoping. `makeDb` ignores the WHERE clause entirely — delete the
 *    predicate and it returns the same fixtures. The C1 plan asked for a
 *    tenant-scoping test in that file; it would have passed with the scoping
 *    removed, so it lives here, where deleting the predicate makes it fail.
 *
 * 3. `numeric(20,6)` round-tripping. `quantity_per_unit` comes back as a
 *    STRING from the driver. `0.5 * 3000` is 1500; `'0.500000' * 3000` in
 *    JavaScript is also 1500, but `'0.500000' + 3000` is a string — the coercion
 *    is only correct because the service calls Number() explicitly, and no mock
 *    that hands back a JS number can show that.
 */
describe('marginByItem — real Postgres', () => {
  let db: Awaited<ReturnType<typeof getPostgresTestDb>>;
  let service: AnalyticsService;

  interface Seeded {
    tenantId: string;
    locationId: string;
    costedProductId: string;
    uncostedProductId: string;
    flourId: string;
    cheeseId: string;
    uomId: string;
  }

  let own: Seeded;
  let other: Seeded;

  const BUSINESS_DATE = '2026-09-07';

  /**
   * One tenant with two sold products: one whose recipe is fully costed, one
   * with no recipe at all.
   *
   * Both tenants get the SAME shape, and the other tenant is seeded FIRST, so a
   * recipe query with its tenant predicate deleted picks up the foreign
   * ingredient rows and the assertions below fail. A fixture where only one
   * tenant had recipes would pass either way.
   */
  async function seed(label: string, costPerUnitMinor: number): Promise<Seeded> {
    const suffix = `${label}-${Date.now()}`;

    const [tenant] = await db
      .insert(schema.tenants)
      .values({ name: `Margin ${label}`, slug: `margin-${suffix}` })
      .returning();

    const [legalEntity] = await db
      .insert(schema.legalEntities)
      .values({ tenantId: tenant.id, name: `LE ${label}`, isDefault: true })
      .returning();

    const [location] = await db
      .insert(schema.locations)
      .values({
        tenantId: tenant.id,
        legalEntityId: legalEntity.id,
        name: `Loc ${label}`,
        code: `mloc-${suffix}`,
      })
      .returning();

    const [costedProduct] = await db
      .insert(schema.products)
      .values({
        tenantId: tenant.id,
        name: `Pica ${label}`,
        sku: `pica-${suffix}`,
        basePriceMinor: 2000,
      })
      .returning();

    const [uncostedProduct] = await db
      .insert(schema.products)
      .values({
        tenantId: tenant.id,
        name: `Kola ${label}`,
        sku: `kola-${suffix}`,
        basePriceMinor: 200,
      })
      .returning();

    const [uom] = await db
      .insert(schema.unitsOfMeasure)
      .values({
        tenantId: tenant.id,
        code: `kg-${suffix}`,
        name: 'Kilogram',
        abbreviation: 'kg',
        type: 'weight',
      })
      .returning();

    // Two ingredients, so the grouping has something to get wrong: the exact
    // unit cost is 0.5 * cost + 2 * (cost / 10).
    const [flour] = await db
      .insert(schema.inventoryProducts)
      .values({
        tenantId: tenant.id,
        unitOfMeasureId: uom.id,
        name: `Brašno ${label}`,
        sku: `brasno-${suffix}`,
        defaultCostMinor: costPerUnitMinor,
      })
      .returning();

    const [cheese] = await db
      .insert(schema.inventoryProducts)
      .values({
        tenantId: tenant.id,
        unitOfMeasureId: uom.id,
        name: `Sir ${label}`,
        sku: `sir-${suffix}`,
        defaultCostMinor: Math.round(costPerUnitMinor / 10),
      })
      .returning();

    await db.insert(schema.productIngredients).values([
      {
        tenantId: tenant.id,
        productId: costedProduct.id,
        inventoryProductId: flour.id,
        // Fractional on purpose: this is the value that arrives as a string.
        quantityPerUnit: '0.500000',
        unitOfMeasureId: uom.id,
      },
      {
        tenantId: tenant.id,
        productId: costedProduct.id,
        inventoryProductId: cheese.id,
        quantityPerUnit: '2.000000',
        unitOfMeasureId: uom.id,
      },
    ]);

    const [order] = await db
      .insert(schema.orders)
      .values({
        tenantId: tenant.id,
        locationId: location.id,
        orderNumber: 1,
        businessDate: BUSINESS_DATE,
        status: 'closed',
        totalMinor: 10000,
      })
      .returning();

    await db.insert(schema.orderItems).values([
      {
        orderId: order.id,
        productId: costedProduct.id,
        productName: `Pica ${label}`,
        quantity: 4,
        unitPriceMinor: 2000,
        lineTotalMinor: 8000,
        status: 'served',
      },
      {
        orderId: order.id,
        productId: uncostedProduct.id,
        productName: `Kola ${label}`,
        quantity: 10,
        unitPriceMinor: 200,
        lineTotalMinor: 2000,
        status: 'served',
      },
    ]);

    return {
      tenantId: tenant.id,
      locationId: location.id,
      costedProductId: costedProduct.id,
      uncostedProductId: uncostedProduct.id,
      flourId: flour.id,
      cheeseId: cheese.id,
      uomId: uom.id,
    };
  }

  beforeAll(async () => {
    db = await getPostgresTestDb();
    service = new AnalyticsService(db);

    // The foreign tenant first, and with a DIFFERENT cost, so a leak changes
    // the number rather than merely adding a row.
    other = await seed('other', 9000);
    own = await seed('own', 3000);

    /*
     * TWO DELIBERATELY INCONSISTENT ROWS, AND WHY THEY HAVE TO BE HERE.
     *
     * Written the obvious way, this suite could not fail with the tenant
     * predicates deleted, and it took a mutation to discover that. The product
     * ids fed into the recipe query come from `salesByItem`, which is already
     * tenant-scoped, so a well-formed database never offers the query a foreign
     * row to pick up — the predicates are unreachable and the test proves
     * nothing about them.
     *
     * What they actually defend against is data the schema permits and no
     * constraint forbids: a `product_ingredients` row whose `tenant_id` does not
     * agree with the tenant owning its `product_id` or its
     * `inventory_product_id`. Both foreign keys point at tenant-owned tables;
     * neither enforces that the three tenants match. So both mismatches are
     * seeded, one per predicate:
     *
     *   P1 — the recipe row itself belongs to the other tenant, but names THIS
     *        tenant's product AND this tenant's ingredient. Only
     *        product_ingredients.tenant_id excludes it.
     *   P2 — the recipe row belongs to this tenant, but names the OTHER
     *        tenant's inventory product. Only inventory_products.tenant_id
     *        excludes it; P1's predicate accepts this row.
     *
     * P1's ingredient has to be one THIS tenant owns, or P2's predicate catches
     * it too and P1 is never the reason anything fails — which is exactly how
     * the first attempt at this suite passed with both predicates deleted.
     * Hence the extra ingredient below, owned by `own` and used by no real
     * recipe.
     */
    const [ownPepper] = await db
      .insert(schema.inventoryProducts)
      .values({
        tenantId: own.tenantId,
        unitOfMeasureId: own.uomId,
        name: 'Biber own',
        sku: `biber-${Date.now()}`,
        defaultCostMinor: 21000,
      })
      .returning();

    await db.insert(schema.productIngredients).values([
      {
        tenantId: other.tenantId,
        productId: own.costedProductId,
        inventoryProductId: ownPepper.id,
        quantityPerUnit: '1.000000',
        unitOfMeasureId: own.uomId,
      },
      {
        tenantId: own.tenantId,
        productId: own.costedProductId,
        inventoryProductId: other.cheeseId,
        quantityPerUnit: '1.000000',
        unitOfMeasureId: own.uomId,
      },
    ]);
  });

  afterAll(async () => {
    await closePostgresTestDb();
  });

  it('seeds two tenants whose costs differ', () => {
    // Non-vacuity: with identical fixtures a leaked recipe would produce the
    // correct number and every assertion below would hold while scoped by
    // nothing.
    expect(own.tenantId).not.toBe(other.tenantId);
    expect(own.costedProductId).not.toBe(other.costedProductId);
  });

  it('costs a product from its recipe, through the join and the numeric column', async () => {
    const result = await service.marginByItem({
      locationId: own.locationId,
      tenantId: own.tenantId,
      from: BUSINESS_DATE,
      to: BUSINESS_DATE,
    });

    const costed = result.rows.find((r) => r.productId === own.costedProductId)!;
    expect(costed).toBeDefined();

    // 0.5 * 3000 + 2 * 300 = 2100 per unit, 4 sold -> 8400.
    // Arriving at 8400 requires the join to have matched BOTH ingredients and
    // the string '0.500000' to have been coerced, not concatenated.
    expect(costed.quantitySold).toBe(4);
    expect(costed.revenueMinor).toBe(8000);
    expect(costed.cogsMinor).toBe(8400);
    expect(costed.marginMinor).toBe(-400);
  });

  it('leaves a product with no recipe unknown rather than free', async () => {
    const result = await service.marginByItem({
      locationId: own.locationId,
      tenantId: own.tenantId,
      from: BUSINESS_DATE,
      to: BUSINESS_DATE,
    });

    const uncosted = result.rows.find((r) => r.productId === own.uncostedProductId)!;
    expect(uncosted.cogsMinor).toBeNull();
    expect(uncosted.marginMinor).toBeNull();
    expect(uncosted.costUnknownReason).toBe('no-recipe');
  });

  it('reports coverage over the range it actually describes', async () => {
    const result = await service.marginByItem({
      locationId: own.locationId,
      tenantId: own.tenantId,
      from: BUSINESS_DATE,
      to: BUSINESS_DATE,
    });

    expect(result.coverage).toEqual({
      itemsWithKnownCost: 1,
      itemsWithUnknownCost: 1,
      revenueWithKnownCostMinor: 8000,
      totalRevenueMinor: 10000,
    });
  });

  it('ignores a recipe row belonging to another tenant', async () => {
    // P1. Deleting `eq(productIngredients.tenantId, ...)` admits a third
    // ingredient at 1 x 21000, taking the unit cost from 2100 to 23100 and the
    // line from 8400 to 92400. Nothing else excludes that row.
    const result = await service.marginByItem({
      locationId: own.locationId,
      tenantId: own.tenantId,
      from: BUSINESS_DATE,
      to: BUSINESS_DATE,
    });

    const costed = result.rows.find((r) => r.productId === own.costedProductId)!;
    expect(costed.cogsMinor).toBe(8400);

    // And the foreign tenant's products must not appear at all.
    const foreignIds = [other.costedProductId, other.uncostedProductId];
    expect(result.rows.filter((r) => foreignIds.includes(r.productId!))).toEqual([]);
  });

  it('ignores an own recipe row that names another tenant ingredient', async () => {
    // P2, which P1's predicate does NOT catch: the row is this tenant's, only
    // the inventory product it points at is foreign. Deleting
    // `eq(inventoryProducts.tenantId, ...)` admits 1 x 900, taking the line
    // from 8400 to 12000.
    const result = await service.marginByItem({
      locationId: own.locationId,
      tenantId: own.tenantId,
      from: BUSINESS_DATE,
      to: BUSINESS_DATE,
    });

    const costed = result.rows.find((r) => r.productId === own.costedProductId)!;
    expect(costed.cogsMinor).toBe(8400);
  });

  it('reports the other tenant its own, different cost', async () => {
    // The scoping has to work in both directions: a predicate that happened to
    // pin everything to one tenant would pass the test above.
    const result = await service.marginByItem({
      locationId: other.locationId,
      tenantId: other.tenantId,
      from: BUSINESS_DATE,
      to: BUSINESS_DATE,
    });

    const costed = result.rows.find((r) => r.productId === other.costedProductId)!;
    // 0.5 * 9000 + 2 * 900 = 6300 per unit, 4 sold -> 25200.
    expect(costed.cogsMinor).toBe(25200);
  });
});
