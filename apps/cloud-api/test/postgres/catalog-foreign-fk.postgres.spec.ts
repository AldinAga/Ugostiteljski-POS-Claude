import { BadRequestException, NotFoundException } from '@nestjs/common';
import { eq } from 'drizzle-orm';
import * as schema from '../../src/database/schema';
import { CatalogService } from '../../src/modules/catalog/catalog.service';
import { closePostgresTestDb, getPostgresTestDb } from './db';

/**
 * A price list written by tenant A must not reference tenant B's location, product or variant.
 * Every rejected call is followed by a check that nothing was written, and each attack uses a
 * real row of the OTHER tenant (a missing id would be rejected with or without the fix).
 */
jest.setTimeout(120_000);

describe('Catalog price list - foreign FK ids, real SQL', () => {
  let db: Awaited<ReturnType<typeof getPostgresTestDb>>;
  let catalog: CatalogService;

  interface Seeded {
    tenantId: string;
    locationId: string;
    productId: string;
    otherProductId: string;
    variantId: string;
  }
  let a: Seeded;
  let b: Seeded;

  async function seed(label: string): Promise<Seeded> {
    const suffix = `${label}-${Date.now()}`;
    const [tenant] = await db
      .insert(schema.tenants)
      .values({ name: `Tenant ${label}`, slug: `fk-${suffix}` })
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
        name: `Loc ${label}`,
        code: `loc-${suffix}`,
      })
      .returning();
    const [product, otherProduct] = await db
      .insert(schema.products)
      .values([
        { tenantId: tenant.id, name: `P1 ${label}`, sku: `p1-${suffix}`, basePriceMinor: 100 },
        { tenantId: tenant.id, name: `P2 ${label}`, sku: `p2-${suffix}`, basePriceMinor: 100 },
      ])
      .returning();
    const [variant] = await db
      .insert(schema.productVariants)
      .values({ productId: product.id, name: `V ${label}` })
      .returning();
    return {
      tenantId: tenant.id,
      locationId: location.id,
      productId: product.id,
      otherProductId: otherProduct.id,
      variantId: variant.id,
    };
  }

  async function itemCount(code: string, tenantId: string) {
    const lists = await db.select().from(schema.priceLists).where(eq(schema.priceLists.code, code));
    return lists.filter((l) => l.tenantId === tenantId).length;
  }

  beforeAll(async () => {
    db = await getPostgresTestDb();
    catalog = new CatalogService(db);
    a = await seed('a');
    b = await seed('b');
  });

  afterAll(async () => {
    await closePostgresTestDb();
  });

  it('accepts own location, product and variant (control)', async () => {
    const list = await catalog.upsertPriceList(
      {
        code: 'ok',
        name: 'ok',
        locationId: a.locationId,
        items: [{ productId: a.productId, variantId: a.variantId, priceMinor: 1 }],
      },
      a.tenantId
    );
    expect(list.tenantId).toBe(a.tenantId);
  });

  it("rejects another tenant's location", async () => {
    await expect(
      catalog.upsertPriceList(
        { code: 'foreign-loc', name: 'x', locationId: b.locationId },
        a.tenantId
      )
    ).rejects.toBeInstanceOf(NotFoundException);
    expect(await itemCount('foreign-loc', a.tenantId)).toBe(0);
  });

  it("rejects another tenant's product", async () => {
    await expect(
      catalog.upsertPriceList(
        { code: 'foreign-prod', name: 'x', items: [{ productId: b.productId, priceMinor: 1 }] },
        a.tenantId
      )
    ).rejects.toBeInstanceOf(NotFoundException);
    expect(await itemCount('foreign-prod', a.tenantId)).toBe(0);
  });

  it("rejects another tenant's variant even when the product is own", async () => {
    await expect(
      catalog.upsertPriceList(
        {
          code: 'foreign-var',
          name: 'x',
          items: [{ productId: a.productId, variantId: b.variantId, priceMinor: 1 }],
        },
        a.tenantId
      )
    ).rejects.toBeInstanceOf(NotFoundException);
    expect(await itemCount('foreign-var', a.tenantId)).toBe(0);
  });

  it('rejects an own variant paired with a different own product', async () => {
    await expect(
      catalog.upsertPriceList(
        {
          code: 'mismatch-var',
          name: 'x',
          items: [{ productId: a.otherProductId, variantId: a.variantId, priceMinor: 1 }],
        },
        a.tenantId
      )
    ).rejects.toBeInstanceOf(NotFoundException);
    expect(await itemCount('mismatch-var', a.tenantId)).toBe(0);
  });

  it('rejects a foreign parent category on create', async () => {
    const [cat] = await db
      .insert(schema.categories)
      .values({ tenantId: b.tenantId, code: `c-${Date.now()}`, name: 'B cat' })
      .returning();
    await expect(
      catalog.createCategory({ code: 'child', name: 'child', parentId: cat.id }, a.tenantId)
    ).rejects.toBeInstanceOf(BadRequestException);
    const written = await db
      .select()
      .from(schema.categories)
      .where(eq(schema.categories.tenantId, a.tenantId));
    expect(written.filter((c) => c.code === 'child')).toHaveLength(0);
  });
});
