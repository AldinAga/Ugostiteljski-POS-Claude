import { Injectable, Inject, NotFoundException } from '@nestjs/common';
import * as schema from '../../database/schema';
import { eq, and, desc } from 'drizzle-orm';

/**
 * `findById`, `update` and `delete` used to take ONLY the row id — no tenant
 * selector at all. That is worse than the client-supplied-tenant shape fixed
 * elsewhere in R3: there, a mismatched value at least reaches TenancyGuard and
 * gets a 403. Here there was nothing for the guard to check, so it passed
 * every request straight through, and any tenant could read, rename or
 * deactivate any other tenant's location by id alone.
 *
 * `tenantId` is REQUIRED everywhere a tenant-owned row is read or written, and
 * `update`/`delete` carry it INSIDE their own mutating statement's WHERE — a
 * read-then-write would leave the write itself unguarded (see
 * PaymentService.closeCashSession for the same claiming-update shape).
 */
@Injectable()
export class LocationService {
  constructor(@Inject('DRIZZLE_DB') private db: any) {}

  async create(
    data: {
      legalEntityId: string;
      name: string;
      code: string;
      type?: string;
      address?: Record<string, unknown>;
      timezone?: string;
      currency?: string;
      language?: string;
      settings?: Record<string, unknown>;
    },
    tenantId: string
  ) {
    // legalEntityId comes from the request body; it must belong to the caller's
    // tenant. Not-found (not Forbidden) so a foreign id is indistinguishable
    // from a nonexistent one. `update` takes no legalEntityId, so only create.
    const [legalEntity] = await this.db
      .select({ id: schema.legalEntities.id })
      .from(schema.legalEntities)
      .where(
        and(
          eq(schema.legalEntities.id, data.legalEntityId),
          eq(schema.legalEntities.tenantId, tenantId)
        )
      )
      .limit(1);
    if (!legalEntity) {
      throw new NotFoundException(`Legal entity ${data.legalEntityId} not found`);
    }

    const [location] = await this.db
      .insert(schema.locations)
      .values({
        id: crypto.randomUUID(),
        tenantId,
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

  async findById(id: string, tenantId: string) {
    const [location] = await this.db
      .select()
      .from(schema.locations)
      .where(and(eq(schema.locations.id, id), eq(schema.locations.tenantId, tenantId)))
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
    }>,
    tenantId: string
  ) {
    const [location] = await this.db
      .update(schema.locations)
      .set({ ...data, updatedAt: new Date() })
      .where(and(eq(schema.locations.id, id), eq(schema.locations.tenantId, tenantId)))
      .returning();
    // An empty RETURNING means the id is foreign or nonexistent: say so instead of a blank 200.
    if (!location) throw new NotFoundException('Location not found');
    return location;
  }

  async delete(id: string, tenantId: string) {
    // Soft delete via isActive flag
    const [deactivated] = await this.db
      .update(schema.locations)
      .set({ isActive: false, updatedAt: new Date() })
      .where(and(eq(schema.locations.id, id), eq(schema.locations.tenantId, tenantId)))
      .returning({ id: schema.locations.id });
    if (!deactivated) throw new NotFoundException('Location not found');
  }
}
