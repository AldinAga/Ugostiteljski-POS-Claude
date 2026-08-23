import {
  BadRequestException,
  ConflictException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { Inject } from '@nestjs/common';
import * as schema from '../../database/schema';
import { and, asc, count, eq } from 'drizzle-orm';

const PG_UNIQUE_VIOLATION = '23505';

@Injectable()
export class CatalogService {
  constructor(@Inject('DRIZZLE_DB') private db: any) {}

  async createTaxProfile(data: {
    tenantId: string;
    code: string;
    name: string;
    rateBps?: number;
    rateType?: string;
    isDefault?: boolean;
  }) {
    try {
      const [taxProfile] = await this.db
        .insert(schema.taxProfiles)
        .values({
          id: crypto.randomUUID(),
          tenantId: data.tenantId,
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

  async createCategory(data: {
    tenantId: string;
    code: string;
    name: string;
    parentId?: string;
    description?: string;
    displayOrder?: number;
    color?: string;
    icon?: string;
  }) {
    try {
      const [category] = await this.db
        .insert(schema.categories)
        .values({
          id: crypto.randomUUID(),
          tenantId: data.tenantId,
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

  async createProduct(data: {
    tenantId: string;
    categoryId?: string;
    taxProfileId?: string;
    sku?: string;
    barcode?: string;
    name: string;
    description?: string;
    basePriceMinor: number;
    currency?: string;
    isSoldByWeight?: boolean;
    kitchenStation?: string;
    preparationMinutes?: number;
    allergens?: string[];
    tags?: string[];
    imageUrl?: string;
    displayOrder?: number;
    metadata?: Record<string, unknown>;
  }) {
    if (data.categoryId) await this.assertCategoryBelongsToTenant(data.categoryId, data.tenantId);
    if (data.taxProfileId)
      await this.assertTaxProfileBelongsToTenant(data.taxProfileId, data.tenantId);

    const [product] = await this.db
      .insert(schema.products)
      .values({
        id: crypto.randomUUID(),
        tenantId: data.tenantId,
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

  async getProduct(id: string) {
    const product = await this.db.query.products.findFirst({
      where: (fields: any, { eq }: any) => eq(fields.id, id),
      with: {
        variants: true,
        productModifierGroups: { with: { group: { with: { modifiers: true } } } },
      },
    });

    if (!product) throw new NotFoundException('Product not found');
    return product;
  }

  async getProductByTenant(id: string, tenantId?: string) {
    const product = await this.db.query.products.findFirst({
      where: (fields: any, { and, eq }: any) =>
        tenantId ? and(eq(fields.id, id), eq(fields.tenantId, tenantId)) : eq(fields.id, id),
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
    'kitchenStation',
    'preparationMinutes',
    'allergens',
    'tags',
    'imageUrl',
    'displayOrder',
    'metadata',
    'isActive',
  ];

  async updateProduct(id: string, data: Partial<schema.NewProduct>, tenantId?: string) {
    // Resolve+scope the owner row first — this both validates any cross-tenant
    // reference changes (categoryId/taxProfileId) AND (when `tenantId` is
    // supplied by the caller, see catalog.controller.ts's PUT route) guarantees
    // the UPDATE below only ever touches a product owned by that tenant. Same
    // IDOR-safety reasoning as OrderService.ensureOrder's tenantId param —
    // without this the UPDATE was previously scoped by id only, so a tenant
    // could edit another tenant's product by guessing/knowing its id.
    const existing = await this.ensureProduct(id, tenantId);
    const ownerTenantId = existing.tenantId as string; // tenantId is not-null in the DB
    if (data.categoryId !== undefined)
      await this.assertCategoryBelongsToTenant(data.categoryId, ownerTenantId);
    if (data.taxProfileId !== undefined)
      await this.assertTaxProfileBelongsToTenant(data.taxProfileId, ownerTenantId);

    const allowed: Record<string, unknown> = {};
    for (const key of CatalogService.UPDATABLE_PRODUCT_FIELDS as string[]) {
      if (data[key as keyof schema.NewProduct] !== undefined) {
        allowed[key] = data[key as keyof schema.NewProduct];
      }
    }
    const predicates = [eq(schema.products.id, id)];
    if (tenantId) predicates.push(eq(schema.products.tenantId, tenantId));
    const [product] = await this.db
      .update(schema.products)
      .set({ ...allowed, updatedAt: new Date() })
      .where(and(...predicates))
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
    tenantId?: string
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

  async createModifierGroup(data: {
    tenantId: string;
    code: string;
    name: string;
    minSelect?: number;
    maxSelect?: number;
    isRequired?: boolean;
    modifiers?: Array<{
      name: string;
      priceDeltaMinor?: number;
      isDefault?: boolean;
      displayOrder?: number;
    }>;
  }) {
    try {
      return await this.db.transaction(async (tx: any) => {
        const [group] = await tx
          .insert(schema.modifierGroups)
          .values({
            id: crypto.randomUUID(),
            tenantId: data.tenantId,
            code: data.code,
            name: data.name,
            minSelect: data.minSelect ?? 0,
            maxSelect: data.maxSelect ?? 1,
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
    tenantId?: string
  ) {
    const product = await this.ensureProduct(productId, tenantId);
    // Same IDOR-safety reasoning as the product lookup above: scope the
    // modifier-group lookup to the product's own tenant (falling back to
    // `tenantId` when it's the only thing we have) so a group belonging to
    // another tenant can't be attached to this product.
    const ownerTenantId = tenantId ?? (product.tenantId as string);
    const group = await this.db.query.modifierGroups.findFirst({
      where: (fields: any, { and, eq }: any) =>
        ownerTenantId
          ? and(eq(fields.id, groupId), eq(fields.tenantId, ownerTenantId))
          : eq(fields.id, groupId),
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

  async upsertPriceList(data: {
    tenantId: string;
    locationId?: string;
    code: string;
    name: string;
    scope?: string;
    currency?: string;
    items?: Array<{ productId: string; variantId?: string; priceMinor: number }>;
  }) {
    try {
      return await this.db.transaction(async (tx: any) => {
        const [priceList] = await tx
          .insert(schema.priceLists)
          .values({
            id: crypto.randomUUID(),
            tenantId: data.tenantId,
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
   * `tenantId`, kad je prosleđen, ograničava lookup na proizvode TOG tenanta —
   * isti IDOR-safety razlog kao `getProductByTenant` (sprečava zaposlenog
   * jednog tenanta da po pogađanom/poznatom ID-u čita ili menja proizvod
   * drugog tenanta preko bilo koje mutacije koja prolazi kroz `ensureProduct`:
   * addVariant, assignModifierGroup).
   */
  private async ensureProduct(id: string, tenantId?: string) {
    const product = await this.db.query.products.findFirst({
      where: (fields: any, { and, eq }: any) =>
        tenantId ? and(eq(fields.id, id), eq(fields.tenantId, tenantId)) : eq(fields.id, id),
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
    if (err && typeof err === 'object' && err.code === PG_UNIQUE_VIOLATION) {
      throw new ConflictException(message);
    }
    throw err;
  }
}
