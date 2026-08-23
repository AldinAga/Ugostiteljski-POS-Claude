import { Injectable, Inject } from '@nestjs/common';
import * as schema from '../../database/schema';
import { eq, and, desc } from 'drizzle-orm';

@Injectable()
export class LegalEntityService {
  constructor(@Inject('DRIZZLE_DB') private db: any) {}

  async create(data: {
    tenantId: string;
    name: string;
    type?: string;
    taxId?: string;
    registrationNumber?: string;
    address?: Record<string, unknown>;
    contactEmail?: string;
    contactPhone?: string;
    isDefault?: boolean;
  }) {
    // If isDefault is true, unset any existing default for this tenant
    if (data.isDefault) {
      await this.db
        .update(schema.legalEntities)
        .set({ isDefault: false, updatedAt: new Date() })
        .where(
          and(
            eq(schema.legalEntities.tenantId, data.tenantId),
            eq(schema.legalEntities.isDefault, true)
          )
        );
    }

    const [entity] = await this.db
      .insert(schema.legalEntities)
      .values({
        id: crypto.randomUUID(),
        tenantId: data.tenantId,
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

  async findById(id: string) {
    const [entity] = await this.db
      .select()
      .from(schema.legalEntities)
      .where(eq(schema.legalEntities.id, id))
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
    }>
  ) {
    if (data.isDefault) {
      const existing = await this.findById(id);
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
      .where(eq(schema.legalEntities.id, id))
      .returning();
    return entity;
  }

  async delete(id: string) {
    // Check if any locations reference this legal entity
    const linkedLocations = await this.db
      .select()
      .from(schema.locations)
      .where(eq(schema.locations.legalEntityId, id))
      .limit(1);

    if (linkedLocations.length > 0) {
      throw new Error('Cannot delete legal entity: locations are still associated with it');
    }

    await this.db.delete(schema.legalEntities).where(eq(schema.legalEntities.id, id));
  }
}
