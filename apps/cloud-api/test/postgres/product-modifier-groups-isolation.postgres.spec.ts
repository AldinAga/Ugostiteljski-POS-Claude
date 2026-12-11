import * as schema from '../../src/database/schema';
import { CatalogService } from '../../src/modules/catalog/catalog.service';
import { closePostgresTestDb, getPostgresTestDb } from './db';

/**
 * product_modifier_groups has no tenant_id, so the only thing keeping tenant B's group off tenant
 * A's product list is the `modifier_groups.tenant_id` predicate in attachModifierGroups. The fake
 * DB harnesses ignore predicates, so this runs against real SQL. The link is inserted directly,
 * bypassing assignModifierGroup's own tenant check, to model a stray or hand-edited row — and both
 * tenants' groups are real, so a missing id cannot make the test pass by accident.
 */
jest.setTimeout(300_000);

describe('attachModifierGroups - tenant isolation of the link join, real SQL', () => {
  let db: Awaited<ReturnType<typeof getPostgresTestDb>>;
  let catalog: CatalogService;

  async function tenantWithProduct(label: string) {
    const suffix = `${label}-${Date.now()}`;
    const [tenant] = await db
      .insert(schema.tenants)
      .values({ name: `Tenant ${label}`, slug: `pmg-${suffix}` })
      .returning();
    const [product] = await db
      .insert(schema.products)
      .values({ tenantId: tenant.id, name: `P ${label}`, sku: `p-${suffix}`, basePriceMinor: 100 })
      .returning();
    const group = await catalog.createModifierGroup(
      { code: 'milk', name: `Milk ${label}`, modifiers: [{ name: `Oat ${label}` }] },
      tenant.id
    );
    return { tenantId: tenant.id, productId: product.id, groupId: group!.id };
  }

  beforeAll(async () => {
    db = await getPostgresTestDb();
    catalog = new CatalogService(db);
  }, 300_000);

  afterAll(async () => {
    await closePostgresTestDb();
  });

  it("never shows another tenant's group on this tenant's product, in either list", async () => {
    const a = await tenantWithProduct('a');
    const b = await tenantWithProduct('b');
    await db.insert(schema.productModifierGroups).values([
      { productId: a.productId, groupId: a.groupId, displayOrder: 0 },
      { productId: a.productId, groupId: b.groupId, displayOrder: 1 }, // the foreign link
    ]);

    const [product] = await catalog.attachModifierGroups(a.tenantId, [{ id: a.productId }]);

    // Control: the own group is there, so an empty result cannot be a vacuous pass.
    expect(product.assignedModifierGroupIds).toEqual([a.groupId]);
    expect(product.modifierGroups.map((g) => g.id)).toEqual([a.groupId]);
    expect(product.assignedModifierGroupIds).not.toContain(b.groupId);
    expect(product.modifierGroups.map((g) => g.id)).not.toContain(b.groupId);
  });
});
