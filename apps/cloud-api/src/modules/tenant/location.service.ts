import { Injectable, Inject } from '@nestjs/common';
import * as schema from '../../database/schema';
import { eq, and, desc } from 'drizzle-orm';

@Injectable()
export class LocationService {
  constructor(@Inject('DRIZZLE_DB') private db: any) {}

  async create(data: {
    tenantId: string;
    legalEntityId: string;
    name: string;
    code: string;
    type?: string;
    address?: Record<string, unknown>;
    timezone?: string;
    currency?: string;
    language?: string;
    settings?: Record<string, unknown>;
  }) {
    const [location] = await this.db
      .insert(schema.locations)
      .values({
        id: crypto.randomUUID(),
        tenantId: data.tenantId,
        legalEntityId: data.legalEntityId,
        name: data.name,
        code: data.code,
        type: data.type || 'restaurant',
        address: data.address || {},
        timezone: data.timezone || 'Europe/Belgrade',
        currency: data.currency || 'RSD',
        language: data.language || 'sr-Latn',
        settings: data.settings || {},
        isActive: true,
        createdAt: new Date(),
        updatedAt: new Date(),
      })
      .returning();
    return location;
  }

  async findById(id: string) {
    const [location] = await this.db
      .select()
      .from(schema.locations)
      .where(eq(schema.locations.id, id))
      .limit(1);
    return location;
  }

  async findByTenant(tenantId: string, activeOnly = false) {
    const where = activeOnly
      ? and(eq(schema.locations.tenantId, tenantId), eq(schema.locations.isActive, true))
      : eq(schema.locations.tenantId, tenantId);
    return this.db
      .select()
      .from(schema.locations)
      .where(where)
      .orderBy(desc(schema.locations.createdAt));
  }

  async findByCode(tenantId: string, code: string) {
    const [location] = await this.db
      .select()
      .from(schema.locations)
      .where(and(eq(schema.locations.tenantId, tenantId), eq(schema.locations.code, code)))
      .limit(1);
    return location;
  }

  async update(
    id: string,
    data: Partial<{
      name: string;
      code: string;
      type: string;
      address: Record<string, unknown>;
      timezone: string;
      currency: string;
      language: string;
      settings: Record<string, unknown>;
      isActive: boolean;
    }>
  ) {
    const [location] = await this.db
      .update(schema.locations)
      .set({ ...data, updatedAt: new Date() })
      .where(eq(schema.locations.id, id))
      .returning();
    return location;
  }

  async delete(id: string) {
    // Soft delete via isActive flag
    await this.db
      .update(schema.locations)
      .set({ isActive: false, updatedAt: new Date() })
      .where(eq(schema.locations.id, id));
  }
}
