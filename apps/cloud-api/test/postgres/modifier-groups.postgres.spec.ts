import { NotFoundException } from '@nestjs/common';
import { and, eq } from 'drizzle-orm';
import * as schema from '../../src/database/schema';
import { CatalogService } from '../../src/modules/catalog/catalog.service';
import { closePostgresTestDb, getPostgresTestDb } from './db';

/**
 * Modifier admin endpoints against real SQL, two tenants. Every attack targets a REAL row of the
 * other tenant (a missing id would 404 with or without the tenant predicate) and is followed by a
 * check that the victim row is untouched.
 */
jest.setTimeout(300_000);

describe('Modifier groups admin - tenant isolation, real SQL', () => {
  let db: Awaited<ReturnType<typeof getPostgresTestDb>>;
  let catalog: CatalogService;

  interface Seeded {
    tenantId: string;
    productId: string;
    groupId: string;
    modifierId: string;
  }
  let a: Seeded;
  let b: Seeded;

  async function seed(label: string): Promise<Seeded> {
    const suffix = `${label}-${Date.now()}`;
    const [tenant] = await db
      .insert(schema.tenants)
      .values({ name: `Tenant ${label}`, slug: `mg-${suffix}` })
      .returning();
    const [product] = await db
      .insert(schema.products)
      .values({ tenantId: tenant.id, name: `P ${label}`, sku: `p-${suffix}`, basePriceMinor: 100 })
      .returning();
    const group = await catalog.createModifierGroup(
      {
        code: 'milk',
        name: `Milk ${label}`,
        modifiers: [{ name: `Oat ${label}`, priceDeltaMinor: 50 }],
      },
      tenant.id
    );
    await catalog.assignModifierGroup(product.id, group!.id, 0, tenant.id);
    return {
      tenantId: tenant.id,
      productId: product.id,
      groupId: group!.id,
      modifierId: group!.modifiers[0].id,
    };
  }

  const groupOf = async (id: string) =>
    (await db.select().from(schema.modifierGroups).where(eq(schema.modifierGroups.id, id)))[0];
  const modifierOf = async (id: string) =>
    (await db.select().from(schema.modifiers).where(eq(schema.modifiers.id, id)))[0];
  const linkCount = async (productId: string, groupId: string) =>
    (
      await db
        .select()
        .from(schema.productModifierGroups)
        .where(
          and(
            eq(schema.productModifierGroups.productId, productId),
            eq(schema.productModifierGroups.groupId, groupId)
          )
        )
    ).length;

  beforeAll(async () => {
    db = await getPostgresTestDb();
    catalog = new CatalogService(db);
    a = await seed('a');
    b = await seed('b');
  }, 300_000);

  afterAll(async () => {
    await closePostgresTestDb();
  });

  it('list returns only own groups with their modifiers', async () => {
    const list = await catalog.listModifierGroups(a.tenantId);
    expect(list.map((g: any) => g.id)).toEqual([a.groupId]);
    expect(list[0].modifiers.map((m: any) => m.id)).toEqual([a.modifierId]);
  });

  it("cannot update another tenant's group", async () => {
    await expect(
      catalog.updateModifierGroup(b.groupId, { name: 'HACKED' }, a.tenantId)
    ).rejects.toBeInstanceOf(NotFoundException);
    expect((await groupOf(b.groupId)).name).toBe('Milk b');
  });

  it("cannot delete another tenant's group", async () => {
    await expect(catalog.deleteModifierGroup(b.groupId, a.tenantId)).rejects.toBeInstanceOf(
      NotFoundException
    );
    expect(await groupOf(b.groupId)).toBeDefined();
  });

  it("cannot add a modifier to another tenant's group", async () => {
    await expect(
      catalog.addModifier(b.groupId, { name: 'Evil' }, a.tenantId)
    ).rejects.toBeInstanceOf(NotFoundException);
    const rows = await db
      .select()
      .from(schema.modifiers)
      .where(eq(schema.modifiers.groupId, b.groupId));
    expect(rows).toHaveLength(1);
  });

  it("cannot update or delete another tenant's modifier", async () => {
    await expect(
      catalog.updateModifier(b.modifierId, { priceDeltaMinor: 999999 }, a.tenantId)
    ).rejects.toBeInstanceOf(NotFoundException);
    await expect(catalog.deleteModifier(b.modifierId, a.tenantId)).rejects.toBeInstanceOf(
      NotFoundException
    );
    expect((await modifierOf(b.modifierId)).priceDeltaMinor).toBe(50);
  });

  it("cannot unassign a group from another tenant's product", async () => {
    await expect(
      catalog.unassignModifierGroup(b.productId, b.groupId, a.tenantId)
    ).rejects.toBeInstanceOf(NotFoundException);
    expect(await linkCount(b.productId, b.groupId)).toBe(1);
  });

  it('max_select NULL means unlimited: it can be created, set, cleared again, and min still binds', async () => {
    const unlimited = await catalog.createModifierGroup(
      { code: 'top', name: 'Dodaci', minSelect: 1, maxSelect: null },
      a.tenantId
    );
    expect((await groupOf(unlimited!.id)).maxSelect).toBeNull();

    // omitted maxSelect keeps the old default of 1
    const plain = await catalog.createModifierGroup({ code: 'plain', name: 'Obicno' }, a.tenantId);
    expect((await groupOf(plain!.id)).maxSelect).toBe(1);

    // a number -> unlimited -> number; null must not be swallowed back into the stored value
    const toNull = await catalog.updateModifierGroup(plain!.id, { maxSelect: null }, a.tenantId);
    expect(toNull.maxSelect).toBeNull();
    const back = await catalog.updateModifierGroup(plain!.id, { maxSelect: 3 }, a.tenantId);
    expect(back.maxSelect).toBe(3);

    // minSelect has no ceiling to be compared with while the group is unlimited, but a finite
    // ceiling below it is still refused
    await expect(
      catalog.updateModifierGroup(unlimited!.id, { minSelect: 50 }, a.tenantId)
    ).resolves.toBeDefined();
    await expect(
      catalog.updateModifierGroup(unlimited!.id, { maxSelect: 0 }, a.tenantId)
    ).rejects.toThrow(/Minimalni broj izbora/);
  });

  it('owner can update, add, unassign (idempotently) and delete', async () => {
    const updated = await catalog.updateModifierGroup(
      a.groupId,
      { name: 'Mleko', maxSelect: 2 },
      a.tenantId
    );
    expect(updated.name).toBe('Mleko');

    const extra = await catalog.addModifier(
      a.groupId,
      { name: 'Soja', priceDeltaMinor: 70 },
      a.tenantId
    );
    const edited = await catalog.updateModifier(extra.id, { priceDeltaMinor: 80 }, a.tenantId);
    expect(edited.priceDeltaMinor).toBe(80);
    await catalog.deleteModifier(extra.id, a.tenantId);
    expect(await modifierOf(extra.id)).toBeUndefined();

    await catalog.unassignModifierGroup(a.productId, a.groupId, a.tenantId);
    await catalog.unassignModifierGroup(a.productId, a.groupId, a.tenantId); // second call must not throw
    expect(await linkCount(a.productId, a.groupId)).toBe(0);

    await catalog.deleteModifierGroup(a.groupId, a.tenantId);
    expect(await groupOf(a.groupId)).toBeUndefined();
    expect(await modifierOf(a.modifierId)).toBeUndefined(); // cascaded
  });
});
