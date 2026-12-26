import {
  BadRequestException,
  ConflictException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { Inject } from '@nestjs/common';
import * as schema from '../../database/schema';
import { and, asc, count, eq, inArray } from 'drizzle-orm';
import { hasPgErrorCode } from '../../common/errors';

const PG_UNIQUE_VIOLATION = '23505';

/** One modifier group as the POS needs it to render the "Stavka" picker. */
export interface CatalogModifierGroup {
  id: string;
  name: string;
  minSelect: number;
  /** null = unlimited: only minSelect constrains the choice. */
  maxSelect: number | null;
  isRequired: boolean;
  displayOrder: number;
  modifiers: Array<{
    id: string;
    name: string;
    priceDeltaMinor: number;
    isDefault: boolean;
    displayOrder: number;
  }>;
}

@Injectable()
export class CatalogService {
  constructor(@Inject('DRIZZLE_DB') private db: any) {}

  async createTaxProfile(
    data: {
      code: string;
      name: string;
      rateBps?: number;
      rateType?: string;
      isDefault?: boolean;
    },
    tenantId: string
  ) {
    try {
      const [taxProfile] = await this.db
        .insert(schema.taxProfiles)
        .values({
          id: crypto.randomUUID(),
          tenantId,
          code: data.code,
          name: data.name,
          rateBps: data.rateBps ?? 0,
          rateType: (data.rateType ?? 'standard') as any,
          isDefault: data.isDefault ?? false,
          isActive: true,
          createdAt: new Date(),
          updatedAt: new Date(),
        })
        .returning();
      return taxProfile;
    } catch (err) {
      this.throwConflictIfUnique(err, `Tax profile code '${data.code}' already exists`);
    }
  }

  async listTaxProfiles(tenantId: string, activeOnly = true) {
    const where = activeOnly
      ? and(eq(schema.taxProfiles.tenantId, tenantId), eq(schema.taxProfiles.isActive, true))
      : eq(schema.taxProfiles.tenantId, tenantId);

    return this.db
      .select()
      .from(schema.taxProfiles)
      .where(where)
      .orderBy(asc(schema.taxProfiles.name));
  }

  async createCategory(
    data: {
      code: string;
      name: string;
      parentId?: string;
      description?: string;
      displayOrder?: number;
      color?: string;
      icon?: string;
    },
    tenantId: string
  ) {
    await this.assertCategoryBelongsToTenant(data.parentId, tenantId);
    try {
      const [category] = await this.db
        .insert(schema.categories)
        .values({
          id: crypto.randomUUID(),
          tenantId,
          code: data.code,
          name: data.name,
          parentId: data.parentId,
          description: data.description,
          displayOrder: data.displayOrder ?? 0,
          color: data.color,
          icon: data.icon,
          isActive: true,
          createdAt: new Date(),
          updatedAt: new Date(),
        })
        .returning();
      return category;
    } catch (err) {
      this.throwConflictIfUnique(err, `Category code '${data.code}' already exists`);
    }
  }

  async listCategories(tenantId: string, activeOnly = true) {
    const where = activeOnly
      ? and(eq(schema.categories.tenantId, tenantId), eq(schema.categories.isActive, true))
      : eq(schema.categories.tenantId, tenantId);

    return this.db
      .select()
      .from(schema.categories)
      .where(where)
      .orderBy(asc(schema.categories.displayOrder), asc(schema.categories.name));
  }

  private static readonly UPDATABLE_CATEGORY_FIELDS: ReadonlyArray<string> = [
    'name',
    'parentId',
    'description',
    'displayOrder',
    'color',
    'icon',
    'imageUrl',
    'isActive',
  ];

  async updateCategory(id: string, data: Record<string, unknown>, tenantId: string) {
    if (data.parentId !== undefined)
      await this.assertCategoryBelongsToTenant(data.parentId as string | undefined, tenantId);

    const allowed: Record<string, unknown> = {};
    for (const key of CatalogService.UPDATABLE_CATEGORY_FIELDS) {
      if (data[key] !== undefined) allowed[key] = data[key];
    }

    const [category] = await this.db
      .update(schema.categories)
      .set({ ...allowed, updatedAt: new Date() })
      .where(and(eq(schema.categories.id, id), eq(schema.categories.tenantId, tenantId)))
      .returning();

    if (!category) throw new NotFoundException('Category not found');
    return category;
  }

  // Soft-delete: a category may already be referenced by products/orders, so this
  // deactivates rather than removes the row — same reasoning as products.isActive.
  async deactivateCategory(id: string, tenantId: string) {
    const [category] = await this.db
      .update(schema.categories)
      .set({ isActive: false, updatedAt: new Date() })
      .where(and(eq(schema.categories.id, id), eq(schema.categories.tenantId, tenantId)))
      .returning();

    if (!category) throw new NotFoundException('Category not found');
    return category;
  }

  // Real delete, unlike deactivateCategory above. Safe at the DB level: the only FK pointing
  // at categories (products.categoryId) is ON DELETE SET NULL (see schema/index.ts), and
  // categories.parentId carries no FK constraint at all -- so this can never fail with a
  // foreign-key violation, only with "not found". A deleted category's products simply lose
  // their category assignment (categoryId -> null), same as deactivating a category already
  // implied ("proizvodi ostaju, kategorija se sakriva") -- deleting goes one step further and
  // removes the row itself rather than leaving an inactive one behind.
  async deleteCategory(id: string, tenantId: string) {
    const [deleted] = await this.db
      .delete(schema.categories)
      .where(and(eq(schema.categories.id, id), eq(schema.categories.tenantId, tenantId)))
      .returning({ id: schema.categories.id });
    if (!deleted) throw new NotFoundException('Category not found');
  }

  // Real delete, unlike UpdateProductDto's isActive flag. Safe at the DB level: every FK
  // pointing at products (productVariants, productModifierGroups, priceListItems,
  // productIngredients) is ON DELETE CASCADE, and the two that must survive a deleted product
  // for historical/reporting reasons (orderItems.productId, inventoryProducts.productId) are
  // ON DELETE SET NULL -- a past order's line item keeps its own productName snapshot, it
  // does not disappear. So this can only fail with "not found", never a FK violation.
  async deleteProduct(id: string, tenantId: string) {
    const [deleted] = await this.db
      .delete(schema.products)
      .where(and(eq(schema.products.id, id), eq(schema.products.tenantId, tenantId)))
      .returning({ id: schema.products.id });
    if (!deleted) throw new NotFoundException('Product not found');
  }

  async setCategoryImage(id: string, imageUrl: string, tenantId: string) {
    const [category] = await this.db
      .update(schema.categories)
      .set({ imageUrl, updatedAt: new Date() })
      .where(and(eq(schema.categories.id, id), eq(schema.categories.tenantId, tenantId)))
      .returning();

    if (!category) throw new NotFoundException('Category not found');
    return category;
  }

  async createProduct(
    data: {
      categoryId?: string;
      taxProfileId?: string;
      sku?: string;
      barcode?: string;
      name: string;
      description?: string;
      basePriceMinor: number;
      currency?: string;
      isSoldByWeight?: boolean;
      refundDisposition?: 'written_off' | 'restocked';
      kitchenStation?: string;
      preparationMinutes?: number;
      allergens?: string[];
      tags?: string[];
      imageUrl?: string;
      displayOrder?: number;
      metadata?: Record<string, unknown>;
    },
    tenantId: string
  ) {
    if (data.categoryId) await this.assertCategoryBelongsToTenant(data.categoryId, tenantId);
    if (data.taxProfileId) await this.assertTaxProfileBelongsToTenant(data.taxProfileId, tenantId);

    const [product] = await this.db
      .insert(schema.products)
      .values({
        id: crypto.randomUUID(),
        tenantId,
        categoryId: data.categoryId,
        taxProfileId: data.taxProfileId,
        sku: data.sku,
        barcode: data.barcode,
        name: data.name,
        description: data.description,
        status: 'active',
        basePriceMinor: data.basePriceMinor,
        currency: data.currency ?? 'RSD',
        isSoldByWeight: data.isSoldByWeight ?? false,
        // Omitted = the column default (written_off), never an explicit guess here.
        ...(data.refundDisposition ? { refundDisposition: data.refundDisposition } : {}),
        kitchenStation: data.kitchenStation,
        preparationMinutes: data.preparationMinutes,
        allergens: data.allergens ?? [],
        tags: data.tags ?? [],
        imageUrl: data.imageUrl,
        displayOrder: data.displayOrder ?? 0,
        metadata: data.metadata ?? {},
        isActive: true,
        createdAt: new Date(),
        updatedAt: new Date(),
      })
      .returning();
    return product;
  }

  async listProducts(filters: {
    tenantId: string;
    categoryId?: string;
    activeOnly?: boolean;
    limit?: number;
    offset?: number;
  }) {
    const predicates = [eq(schema.products.tenantId, filters.tenantId)];
    if (filters.categoryId) predicates.push(eq(schema.products.categoryId, filters.categoryId));
    if (filters.activeOnly !== false) predicates.push(eq(schema.products.isActive, true));

    const limit = Math.min(Math.max(filters.limit ?? 100, 1), 500);
    const offset = Math.max(filters.offset ?? 0, 0);

    return this.db
      .select()
      .from(schema.products)
      .where(and(...predicates))
      .orderBy(asc(schema.products.displayOrder), asc(schema.products.name))
      .limit(limit)
      .offset(offset);
  }

  /**
   * Adds each product's ACTIVE modifier groups (with ACTIVE modifiers) for the POS picker, in one
   * query for the whole page — never one per product. Filtering happens in code rather than in
   * SQL so the unit harness (which ignores predicates) can prove it; the sets are tiny.
   */
  async attachModifierGroups<T extends { id: string }>(
    tenantId: string,
    products: T[]
  ): Promise<
    Array<T & { modifierGroups: CatalogModifierGroup[]; assignedModifierGroupIds: string[] }>
  > {
    if (products.length === 0) return [];
    const rows: any[] = await this.db
      .select({
        productId: schema.productModifierGroups.productId,
        linkOrder: schema.productModifierGroups.displayOrder,
        group: schema.modifierGroups,
        modifier: schema.modifiers,
      })
      .from(schema.productModifierGroups)
      .innerJoin(
        schema.modifierGroups,
        eq(schema.modifierGroups.id, schema.productModifierGroups.groupId)
      )
      .leftJoin(schema.modifiers, eq(schema.modifiers.groupId, schema.modifierGroups.id))
      .where(
        and(
          inArray(
            schema.productModifierGroups.productId,
            products.map((p) => p.id)
          ),
          eq(schema.modifierGroups.tenantId, tenantId)
        )
      );

    const byProduct = new Map<string, Map<string, CatalogModifierGroup & { linkOrder: number }>>();
    // Every link, before the active filters below. The POS picker must not show an inactive or
    // empty group, but the admin form has to know the link still exists or it cannot show or
    // remove it. Same query, so no extra round trip.
    const assigned = new Map<string, Map<string, { link: number; display: number }>>();
    for (const row of rows) {
      if (!row.group) continue;
      const links = assigned.get(row.productId) ?? new Map();
      assigned.set(row.productId, links);
      if (!links.has(row.group.id)) {
        links.set(row.group.id, { link: row.linkOrder ?? 0, display: row.group.displayOrder });
      }
    }
    for (const row of rows) {
      if (!row.group || row.group.isActive === false) continue;
      if (!row.modifier || row.modifier.isActive === false) continue;
      const groups = byProduct.get(row.productId) ?? new Map();
      byProduct.set(row.productId, groups);
      let group = groups.get(row.group.id);
      if (!group) {
        group = {
          id: row.group.id,
          name: row.group.name,
          minSelect: row.group.minSelect,
          maxSelect: row.group.maxSelect,
          isRequired: row.group.isRequired,
          displayOrder: row.group.displayOrder,
          linkOrder: row.linkOrder ?? 0,
          modifiers: [],
        };
        groups.set(row.group.id, group);
      }
      group.modifiers.push({
        id: row.modifier.id,
        name: row.modifier.name,
        priceDeltaMinor: row.modifier.priceDeltaMinor,
        isDefault: row.modifier.isDefault,
        displayOrder: row.modifier.displayOrder,
      });
    }

    return products.map((product) => {
      const groups = [...(byProduct.get(product.id)?.values() ?? [])]
        .sort((a, b) => a.linkOrder - b.linkOrder || a.displayOrder - b.displayOrder)
        .map(({ linkOrder: _linkOrder, ...group }) => ({
          ...group,
          modifiers: [...group.modifiers].sort((a, b) => a.displayOrder - b.displayOrder),
        }));
      const assignedModifierGroupIds = [...(assigned.get(product.id) ?? [])]
        // Same tie-break as modifierGroups, so equal link orders list the same way in both.
        .sort((a, b) => a[1].link - b[1].link || a[1].display - b[1].display)
        .map(([id]) => id);
      return { ...product, modifierGroups: groups, assignedModifierGroupIds };
    });
  }

  async countProducts(filters: { tenantId: string; categoryId?: string; activeOnly?: boolean }) {
    const predicates = [eq(schema.products.tenantId, filters.tenantId)];
    if (filters.categoryId) predicates.push(eq(schema.products.categoryId, filters.categoryId));
    if (filters.activeOnly !== false) predicates.push(eq(schema.products.isActive, true));

    const [row] = await this.db
      .select({ value: count() })
      .from(schema.products)
      .where(and(...predicates));
    return Number(row?.value ?? 0);
  }

  async getProductByTenant(id: string, tenantId: string) {
    const product = await this.db.query.products.findFirst({
      where: (fields: any, { and, eq }: any) =>
        and(eq(fields.id, id), eq(fields.tenantId, tenantId)),
      with: {
        variants: true,
        productModifierGroups: { with: { group: { with: { modifiers: true } } } },
      },
    });

    if (!product) throw new NotFoundException('Product not found');
    return product;
  }

  // Kolone koje klijent sme da menja — sprečava prepisivanje id/tenantId/createdAt.
  private static readonly UPDATABLE_PRODUCT_FIELDS: ReadonlyArray<keyof schema.NewProduct> = [
    'categoryId',
    'taxProfileId',
    'sku',
    'barcode',
    'name',
    'description',
    'status',
    'basePriceMinor',
    'currency',
    'isSoldByWeight',
    'refundDisposition',
    'kitchenStation',
    'preparationMinutes',
    'allergens',
    'tags',
    'imageUrl',
    'displayOrder',
    'metadata',
    'isActive',
  ];

  async updateProduct(id: string, data: Partial<schema.NewProduct>, tenantId: string) {
    // Resolve+scope the owner row first — this both validates any cross-tenant
    // reference changes (categoryId/taxProfileId) AND guarantees the UPDATE
    // below only ever touches a product owned by that tenant. Same
    // IDOR-safety reasoning as OrderService.ensureOrder's tenantId param —
    // without this the UPDATE was previously scoped by id only, so a tenant
    // could edit another tenant's product by guessing/knowing its id.
    const _existing = await this.ensureProduct(id, tenantId);
    if (data.categoryId !== undefined)
      await this.assertCategoryBelongsToTenant(data.categoryId, tenantId);
    if (data.taxProfileId !== undefined)
      await this.assertTaxProfileBelongsToTenant(data.taxProfileId, tenantId);

    const allowed: Record<string, unknown> = {};
    for (const key of CatalogService.UPDATABLE_PRODUCT_FIELDS as string[]) {
      if (data[key as keyof schema.NewProduct] !== undefined) {
        allowed[key] = data[key as keyof schema.NewProduct];
      }
    }
    const [product] = await this.db
      .update(schema.products)
      .set({ ...allowed, updatedAt: new Date() })
      .where(and(eq(schema.products.id, id), eq(schema.products.tenantId, tenantId)))
      .returning();

    if (!product) throw new NotFoundException('Product not found');
    return product;
  }

  async setProductImage(id: string, imageUrl: string, tenantId: string) {
    const [product] = await this.db
      .update(schema.products)
      .set({ imageUrl, updatedAt: new Date() })
      .where(and(eq(schema.products.id, id), eq(schema.products.tenantId, tenantId)))
      .returning();

    if (!product) throw new NotFoundException('Product not found');
    return product;
  }

  async addVariant(
    productId: string,
    data: {
      name: string;
      sku?: string;
      priceDeltaMinor?: number;
      isDefault?: boolean;
      displayOrder?: number;
    },
    tenantId: string
  ) {
    await this.ensureProduct(productId, tenantId);

    // Exactly one variant may be the default. If the incoming variant claims the
    // default flag, demote every existing default first. If it does not and the
    // product has no default yet, promote the new variant automatically so a
    // product never ends up without a default.
    //
    // Wrapped in a transaction (mirroring createModifierGroup/upsertPriceList's
    // multi-step writes) so the "read current default, then write" sequence is
    // atomic — outside a transaction two concurrent addVariant calls could both
    // read "no default yet" before either insert lands, and both end up
    // promoting themselves, violating the "exactly one default variant" invariant.
    return this.db.transaction(async (tx: any) => {
      const isDefault = data.isDefault ?? false;
      let effectiveIsDefault = isDefault;
      if (isDefault) {
        await tx
          .update(schema.productVariants)
          .set({ isDefault: false, updatedAt: new Date() })
          .where(
            and(
              eq(schema.productVariants.productId, productId),
              eq(schema.productVariants.isDefault, true)
            )
          );
      } else {
        const existing = await tx.query.productVariants.findFirst({
          where: (fields: any, { and, eq }: any) =>
            and(eq(fields.productId, productId), eq(fields.isDefault, true)),
        });
        effectiveIsDefault = !existing;
      }

      const [variant] = await tx
        .insert(schema.productVariants)
        .values({
          id: crypto.randomUUID(),
          productId,
          name: data.name,
          sku: data.sku,
          priceDeltaMinor: data.priceDeltaMinor ?? 0,
          isDefault: effectiveIsDefault,
          displayOrder: data.displayOrder ?? 0,
          isActive: true,
          createdAt: new Date(),
          updatedAt: new Date(),
        })
        .returning();
      return variant;
    });
  }

  async createModifierGroup(
    data: {
      code: string;
      name: string;
      minSelect?: number;
      /** null = unlimited (no upper bound); omitted = 1. */
      maxSelect?: number | null;
      isRequired?: boolean;
      modifiers?: Array<{
        name: string;
        priceDeltaMinor?: number;
        isDefault?: boolean;
        displayOrder?: number;
      }>;
    },
    tenantId: string
  ) {
    try {
      return await this.db.transaction(async (tx: any) => {
        const [group] = await tx
          .insert(schema.modifierGroups)
          .values({
            id: crypto.randomUUID(),
            tenantId,
            code: data.code,
            name: data.name,
            minSelect: data.minSelect ?? 0,
            // Not `?? 1`: an explicit null must survive as "unlimited".
            maxSelect: data.maxSelect === undefined ? 1 : data.maxSelect,
            isRequired: data.isRequired ?? false,
            isActive: true,
            createdAt: new Date(),
            updatedAt: new Date(),
          })
          .returning();

        if (data.modifiers?.length) {
          await tx.insert(schema.modifiers).values(
            data.modifiers.map((modifier) => ({
              id: crypto.randomUUID(),
              groupId: group.id,
              name: modifier.name,
              priceDeltaMinor: modifier.priceDeltaMinor ?? 0,
              isDefault: modifier.isDefault ?? false,
              displayOrder: modifier.displayOrder ?? 0,
              isActive: true,
              createdAt: new Date(),
              updatedAt: new Date(),
            }))
          );
        }

        return tx.query.modifierGroups.findFirst({
          where: (fields: any, { eq }: any) => eq(fields.id, group.id),
          with: { modifiers: true },
        });
      });
    } catch (err) {
      this.throwConflictIfUnique(err, `Modifier group code '${data.code}' already exists`);
    }
  }

  async assignModifierGroup(
    productId: string,
    groupId: string,
    displayOrder = 0,
    tenantId: string
  ) {
    await this.ensureProduct(productId, tenantId);
    // Same IDOR-safety reasoning as the product lookup above: scope the
    // modifier-group lookup to the product's tenant so a group belonging to
    // another tenant can't be attached to this product.
    const group = await this.db.query.modifierGroups.findFirst({
      where: (fields: any, { and, eq }: any) =>
        and(eq(fields.id, groupId), eq(fields.tenantId, tenantId)),
    });
    if (!group) throw new NotFoundException('Modifier group not found');

    const [link] = await this.db
      .insert(schema.productModifierGroups)
      .values({ productId, groupId, displayOrder })
      .onConflictDoUpdate({
        target: [schema.productModifierGroups.productId, schema.productModifierGroups.groupId],
        set: { displayOrder },
      })
      .returning();
    return link;
  }

  // Admin list: every group of the tenant (inactive ones included, so the screen can re-enable
  // them) with all its modifiers. Unlike attachModifierGroups this is not the POS picker view.
  async listModifierGroups(tenantId: string) {
    const groups = await this.db.query.modifierGroups.findMany({
      where: (fields: any, { eq }: any) => eq(fields.tenantId, tenantId),
      with: { modifiers: true },
    });
    return groups
      .map((g: any) => ({
        ...g,
        modifiers: [...g.modifiers].sort((a: any, b: any) => a.displayOrder - b.displayOrder),
      }))
      .sort((a: any, b: any) => a.displayOrder - b.displayOrder || a.name.localeCompare(b.name));
  }

  async updateModifierGroup(
    id: string,
    data: {
      code?: string;
      name?: string;
      minSelect?: number;
      /** null = unlimited (no upper bound). */
      maxSelect?: number | null;
      isRequired?: boolean;
      displayOrder?: number;
      isActive?: boolean;
    },
    tenantId: string
  ) {
    const existing = await this.findGroupOrThrow(id, tenantId);
    const minSelect = data.minSelect ?? existing.minSelect;
    // `??` would turn an explicit null ("unlimited") back into the stored number, so compare to
    // undefined: undefined keeps the stored value, null means no upper bound.
    const maxSelect = data.maxSelect === undefined ? existing.maxSelect : data.maxSelect;
    if (maxSelect !== null && minSelect > maxSelect) {
      throw new BadRequestException('Minimalni broj izbora ne može biti veći od maksimalnog');
    }

    const set: Record<string, unknown> = {};
    for (const key of [
      'code',
      'name',
      'minSelect',
      'maxSelect',
      'isRequired',
      'displayOrder',
      'isActive',
    ] as const) {
      if (data[key] !== undefined) set[key] = data[key];
    }

    try {
      const [group] = await this.db
        .update(schema.modifierGroups)
        .set({ ...set, updatedAt: new Date() })
        .where(and(eq(schema.modifierGroups.id, id), eq(schema.modifierGroups.tenantId, tenantId)))
        .returning();
      if (!group) throw new NotFoundException('Modifier group not found');
      return group;
    } catch (err) {
      // Rethrows NotFound (and anything else non-unique) unchanged.
      this.throwConflictIfUnique(err, `Modifier group code '${data.code}' already exists`);
    }
  }

  // Hard delete is safe for history: order_item_modifiers copies name and price at order time and
  // its modifier_id/group_id FKs are ON DELETE SET NULL, while product links and modifiers cascade.
  // A POS with a stale cached picker gets a clear 400 from the order service (it re-validates
  // every modifierId against the catalog). Use isActive=false to hide without deleting.
  async deleteModifierGroup(id: string, tenantId: string) {
    const [deleted] = await this.db
      .delete(schema.modifierGroups)
      .where(and(eq(schema.modifierGroups.id, id), eq(schema.modifierGroups.tenantId, tenantId)))
      .returning({ id: schema.modifierGroups.id });
    if (!deleted) throw new NotFoundException('Modifier group not found');
  }

  async addModifier(
    groupId: string,
    data: { name: string; priceDeltaMinor?: number; isDefault?: boolean; displayOrder?: number },
    tenantId: string
  ) {
    await this.findGroupOrThrow(groupId, tenantId);
    const [modifier] = await this.db
      .insert(schema.modifiers)
      .values({
        id: crypto.randomUUID(),
        groupId,
        name: data.name,
        priceDeltaMinor: data.priceDeltaMinor ?? 0,
        isDefault: data.isDefault ?? false,
        displayOrder: data.displayOrder ?? 0,
        isActive: true,
        createdAt: new Date(),
        updatedAt: new Date(),
      })
      .returning();
    return modifier;
  }

  async updateModifier(
    id: string,
    data: {
      name?: string;
      priceDeltaMinor?: number;
      isDefault?: boolean;
      displayOrder?: number;
      isActive?: boolean;
    },
    tenantId: string
  ) {
    const existing = await this.findModifierOrThrow(id, tenantId);
    const set: Record<string, unknown> = {};
    for (const key of [
      'name',
      'priceDeltaMinor',
      'isDefault',
      'displayOrder',
      'isActive',
    ] as const) {
      if (data[key] !== undefined) set[key] = data[key];
    }
    // groupId comes from the tenant-verified row, so the write cannot leave the caller's tenant.
    const [modifier] = await this.db
      .update(schema.modifiers)
      .set({ ...set, updatedAt: new Date() })
      .where(and(eq(schema.modifiers.id, id), eq(schema.modifiers.groupId, existing.groupId)))
      .returning();
    if (!modifier) throw new NotFoundException('Modifier not found');
    return modifier;
  }

  async deleteModifier(id: string, tenantId: string) {
    const existing = await this.findModifierOrThrow(id, tenantId);
    await this.db
      .delete(schema.modifiers)
      .where(and(eq(schema.modifiers.id, id), eq(schema.modifiers.groupId, existing.groupId)));
  }

  // Idempotent: unassigning a group that is not (or no longer) linked is a no-op. The product is
  // tenant-checked, and the link row is only reachable through that product.
  async unassignModifierGroup(productId: string, groupId: string, tenantId: string) {
    await this.ensureProduct(productId, tenantId);
    await this.db
      .delete(schema.productModifierGroups)
      .where(
        and(
          eq(schema.productModifierGroups.productId, productId),
          eq(schema.productModifierGroups.groupId, groupId)
        )
      );
  }

  private async findGroupOrThrow(id: string, tenantId: string) {
    const group = await this.db.query.modifierGroups.findFirst({
      where: (fields: any, { and, eq }: any) =>
        and(eq(fields.id, id), eq(fields.tenantId, tenantId)),
    });
    if (!group) throw new NotFoundException('Modifier group not found');
    return group;
  }

  // modifiers has no tenant_id; ownership is decided by the parent group's tenant.
  private async findModifierOrThrow(id: string, tenantId: string) {
    const [row] = await this.db
      .select({ modifier: schema.modifiers })
      .from(schema.modifiers)
      .innerJoin(schema.modifierGroups, eq(schema.modifierGroups.id, schema.modifiers.groupId))
      .where(and(eq(schema.modifiers.id, id), eq(schema.modifierGroups.tenantId, tenantId)));
    if (!row) throw new NotFoundException('Modifier not found');
    return row.modifier;
  }

  async upsertPriceList(
    data: {
      locationId?: string;
      code: string;
      name: string;
      scope?: string;
      currency?: string;
      items?: Array<{ productId: string; variantId?: string; priceMinor: number }>;
    },
    tenantId: string
  ) {
    await this.assertPriceListRefsBelongToTenant(data, tenantId);
    try {
      return await this.db.transaction(async (tx: any) => {
        const [priceList] = await tx
          .insert(schema.priceLists)
          .values({
            id: crypto.randomUUID(),
            tenantId,
            locationId: data.locationId,
            code: data.code,
            name: data.name,
            scope: (data.scope ?? 'location') as any,
            currency: data.currency ?? 'RSD',
            isActive: true,
            createdAt: new Date(),
            updatedAt: new Date(),
          })
          .onConflictDoUpdate({
            target: [schema.priceLists.tenantId, schema.priceLists.code],
            set: {
              name: data.name,
              locationId: data.locationId,
              scope: (data.scope ?? 'location') as any,
              updatedAt: new Date(),
            },
          })
          .returning();

        if (data.items?.length) {
          // Replace existing price items (delete-then-insert "upsert" semantics),
          // done inside the same transaction so a failure rolls both back.
          await tx
            .delete(schema.priceListItems)
            .where(eq(schema.priceListItems.priceListId, priceList.id));

          await tx.insert(schema.priceListItems).values(
            data.items.map((item) => ({
              id: crypto.randomUUID(),
              priceListId: priceList.id,
              productId: item.productId,
              variantId: item.variantId,
              priceMinor: item.priceMinor,
              createdAt: new Date(),
              updatedAt: new Date(),
            }))
          );
        }

        return priceList;
      });
    } catch (err) {
      this.throwConflictIfUnique(err, `Price list code '${data.code}' already exists`);
    }
  }

  /**
   * Ograničava lookup na proizvode datog tenanta — isti IDOR-safety razlog kao
   * `getProductByTenant` za svaku mutaciju koja prolazi kroz `ensureProduct`.
   */
  private async ensureProduct(id: string, tenantId: string) {
    const product = await this.db.query.products.findFirst({
      where: (fields: any, { and, eq }: any) =>
        and(eq(fields.id, id), eq(fields.tenantId, tenantId)),
    });
    if (!product) throw new NotFoundException('Product not found');
    return product;
  }

  // Ensures a category reference points at a row owned by the given tenant.
  private async assertCategoryBelongsToTenant(
    categoryId: string | null | undefined,
    tenantId: string
  ) {
    if (!categoryId) return;
    const category = await this.db.query.categories.findFirst({
      where: (fields: any, { and, eq }: any) =>
        and(eq(fields.id, categoryId), eq(fields.tenantId, tenantId)),
    });
    if (!category) throw new BadRequestException('Category does not belong to this tenant');
  }

  // locationId, productId and variantId arrive in the request body and are not authorization.
  // product_variants has no tenant_id, so a variant is checked through its parent product.
  private async assertPriceListRefsBelongToTenant(
    data: { locationId?: string; items?: Array<{ productId: string; variantId?: string }> },
    tenantId: string
  ) {
    if (data.locationId) {
      const [location] = await this.db
        .select({ id: schema.locations.id })
        .from(schema.locations)
        .where(
          and(eq(schema.locations.id, data.locationId), eq(schema.locations.tenantId, tenantId))
        );
      if (!location) throw new NotFoundException('Location not found');
    }
    if (!data.items?.length) return;

    const productIds = [...new Set(data.items.map((i) => i.productId))];
    const products: Array<{ id: string }> = await this.db
      .select({ id: schema.products.id })
      .from(schema.products)
      .where(and(inArray(schema.products.id, productIds), eq(schema.products.tenantId, tenantId)));
    if (products.length !== productIds.length) throw new NotFoundException('Product not found');

    const variantIds = [...new Set(data.items.flatMap((i) => (i.variantId ? [i.variantId] : [])))];
    if (!variantIds.length) return;
    const variants: Array<{ id: string; productId: string }> = await this.db
      .select({ id: schema.productVariants.id, productId: schema.productVariants.productId })
      .from(schema.productVariants)
      .innerJoin(schema.products, eq(schema.products.id, schema.productVariants.productId))
      .where(
        and(inArray(schema.productVariants.id, variantIds), eq(schema.products.tenantId, tenantId))
      );
    const owner = new Map(variants.map((v) => [v.id, v.productId]));
    for (const item of data.items) {
      if (item.variantId && owner.get(item.variantId) !== item.productId)
        throw new NotFoundException('Variant not found');
    }
  }

  // Ensures a tax profile reference points at a row owned by the given tenant.
  private async assertTaxProfileBelongsToTenant(
    taxProfileId: string | null | undefined,
    tenantId: string
  ) {
    if (!taxProfileId) return;
    const profile = await this.db.query.taxProfiles.findFirst({
      where: (fields: any, { and, eq }: any) =>
        and(eq(fields.id, taxProfileId), eq(fields.tenantId, tenantId)),
    });
    if (!profile) throw new BadRequestException('Tax profile does not belong to this tenant');
  }

  // Re-raises Postgres unique violations (23505) as a friendly 409 Conflict,
  // otherwise rethrows the original error untouched.
  private throwConflictIfUnique(err: any, message: string): never {
    if (hasPgErrorCode(err, PG_UNIQUE_VIOLATION)) {
      throw new ConflictException(message);
    }
    throw err;
  }
}
