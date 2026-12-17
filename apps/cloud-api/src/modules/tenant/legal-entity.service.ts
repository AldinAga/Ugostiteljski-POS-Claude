import { Injectable, Inject, NotFoundException, ConflictException } from '@nestjs/common';
import * as schema from '../../database/schema';
import { eq, and, desc } from 'drizzle-orm';

/**
 * Same defect and same fix as LocationService: `findById`, `update` and
 * `delete` took ONLY the row id, with no tenant selector for TenancyGuard to
 * check and no predicate in the SQL either. Any tenant could read, rename or
 * delete any other tenant's legal entity by id — the tax identity a fiscal
 * receipt is issued under.
 *
 * `tenantId` is REQUIRED everywhere; `update`/`delete` carry it INSIDE their
 * own mutating statement's WHERE (claiming update/delete — see
 * PaymentService.closeCashSession for the same shape). Where a business rule
 * still needs a preceding read (unsetting a previous default, checking for
 * linked locations before delete), that read is scoped too — a scoped read
 * before a claiming write is fine; an UNSCOPED read gating a write is the bug
 * this file used to have.
 */
@Injectable()
export class LegalEntityService {
  constructor(@Inject('DRIZZLE_DB') private db: any) {}

  async create(
    data: {
      name: string;
      type?: string;
      taxId?: string;
      registrationNumber?: string;
      address?: Record<string, unknown>;
      contactEmail?: string;
      contactPhone?: string;
      isDefault?: boolean;
    },
    tenantId: string
  ) {
    // If isDefault is true, unset any existing default for this tenant
    if (data.isDefault) {
      await this.db
        .update(schema.legalEntities)
        .set({ isDefault: false, updatedAt: new Date() })
        .where(
          and(eq(schema.legalEntities.tenantId, tenantId), eq(schema.legalEntities.isDefault, true))
        );
    }

    const [entity] = await this.db
      .insert(schema.legalEntities)
      .values({
        id: crypto.randomUUID(),
        tenantId,
        name: data.name,
        type: data.type || 'llc',
        taxId: data.taxId,
        registrationNumber: data.registrationNumber,
        address: data.address || {},
        contactEmail: data.contactEmail,
        contactPhone: data.contactPhone,
        isDefault: data.isDefault || false,
        createdAt: new Date(),
        updatedAt: new Date(),
      })
      .returning();
    return entity;
  }

  async findById(id: string, tenantId: string) {
    const [entity] = await this.db
      .select()
      .from(schema.legalEntities)
      .where(and(eq(schema.legalEntities.id, id), eq(schema.legalEntities.tenantId, tenantId)))
      .limit(1);
    return entity;
  }

  async findByTenant(tenantId: string) {
    return this.db
      .select()
      .from(schema.legalEntities)
      .where(eq(schema.legalEntities.tenantId, tenantId))
      .orderBy(desc(schema.legalEntities.createdAt));
  }

  async findDefaultForTenant(tenantId: string) {
    const [entity] = await this.db
      .select()
      .from(schema.legalEntities)
      .where(
        and(eq(schema.legalEntities.tenantId, tenantId), eq(schema.legalEntities.isDefault, true))
      )
      .limit(1);
    return entity;
  }

  async update(
    id: string,
    data: Partial<{
      name: string;
      type: string;
      taxId: string;
      registrationNumber: string;
      address: Record<string, unknown>;
      contactEmail: string;
      contactPhone: string;
      isDefault: boolean;
    }>,
    tenantId: string
  ) {
    if (data.isDefault) {
      // Scoped read: confirms the row is this tenant's before touching any
      // OTHER row of this tenant's "unset previous default" side-effect.
      const existing = await this.findById(id, tenantId);
      if (existing) {
        await this.db
          .update(schema.legalEntities)
          .set({ isDefault: false, updatedAt: new Date() })
          .where(
            and(
              eq(schema.legalEntities.tenantId, existing.tenantId),
              eq(schema.legalEntities.isDefault, true)
            )
          );
      }
    }

    const [entity] = await this.db
      .update(schema.legalEntities)
      .set({ ...data, updatedAt: new Date() })
      .where(and(eq(schema.legalEntities.id, id), eq(schema.legalEntities.tenantId, tenantId)))
      .returning();
    if (!entity) throw new NotFoundException('Legal entity not found');
    return entity;
  }

  async delete(id: string, tenantId: string) {
    // Scoped existence check first: a cross-tenant id must not even confirm
    // whether the row exists, let alone whether it has linked locations.
    const entity = await this.findById(id, tenantId);
    if (!entity) throw new NotFoundException('Legal entity not found');

    // Check if any locations reference this legal entity
    const linkedLocations = await this.db
      .select()
      .from(schema.locations)
      .where(eq(schema.locations.legalEntityId, id))
      .limit(1);

    if (linkedLocations.length > 0) {
      throw new ConflictException(
        'Cannot delete legal entity: locations are still associated with it'
      );
    }

    // The DELETE itself also carries the tenant predicate — defence in depth
    // on top of the scoped read above, not a substitute for it.
    await this.db
      .delete(schema.legalEntities)
      .where(and(eq(schema.legalEntities.id, id), eq(schema.legalEntities.tenantId, tenantId)));
  }
}
