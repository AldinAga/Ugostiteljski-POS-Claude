import { Injectable, NotFoundException } from '@nestjs/common';
import { Inject } from '@nestjs/common';
import * as schema from '../../database/schema';
import { eq, and, desc, asc, inArray } from 'drizzle-orm';

/**
 * TENANT SCOPING HERE IS A SUBQUERY, NOT A COLUMN PREDICATE.
 *
 * `areas` has no `tenant_id`. It hangs off a location, and the tenant is one
 * hop away on `locations`. That is why scoping was missing from every method in
 * this file until `test/postgres/tenant-isolation.postgres.spec.ts` was written:
 * there was nothing on the row to filter on, so nothing looked absent.
 *
 * What that cost, before the fix: `GET /areas` with no query parameter returned
 * every area of every tenant on the installation, and `GET /areas?locationId=`
 * returned any tenant's areas to any caller who knew a location id. Location
 * ids arrive from the client and are not authorization.
 *
 * `tenantId` is REQUIRED on every method rather than optional, so a controller
 * that forgets to pass it fails to compile instead of silently reading across
 * tenants. The optional-`tenantId?` shape used elsewhere in this codebase is
 * what let this happen — the caller was simply never updated.
 */
@Injectable()
export class AreaService {
  constructor(@Inject('DRIZZLE_DB') private db: any) {}

  /**
   * The locations this tenant owns, as a subquery.
   *
   * Used instead of a join so every method keeps returning bare `areas` rows —
   * a join would nest them under a table key and change the shape of responses
   * this controller already serves.
   */
  private tenantLocationIds(tenantId: string) {
    return this.db
      .select({ id: schema.locations.id })
      .from(schema.locations)
      .where(eq(schema.locations.tenantId, tenantId));
  }

  async create(
    data: {
      locationId: string;
      name: string;
      code: string;
      type?: string;
      displayOrder?: number;
      settings?: Record<string, unknown>;
    },
    tenantId: string
  ) {
    // The location lookup is the authorization check, so it must be scoped:
    // unscoped, it confirmed the location merely EXISTS, which let a caller in
    // one tenant create an area inside another tenant's location.
    const location = await this.db.query.locations.findFirst({
      where: (fields: any, { eq, and }: any) =>
        and(eq(fields.id, data.locationId), eq(fields.tenantId, tenantId)),
    });

    if (!location) {
      throw new NotFoundException('Location not found');
    }

    const [area] = await this.db
      .insert(schema.areas)
      .values({
        id: crypto.randomUUID(),
        locationId: data.locationId,
        name: data.name,
        code: data.code,
        type: data.type || 'dining_room',
        displayOrder: data.displayOrder || 0,
        settings: data.settings || {},
        isActive: true,
        createdAt: new Date(),
        updatedAt: new Date(),
      })
      .returning();
    return area;
  }

  async findById(id: string, tenantId: string) {
    const [area] = await this.db
      .select()
      .from(schema.areas)
      .where(
        and(
          eq(schema.areas.id, id),
          inArray(schema.areas.locationId, this.tenantLocationIds(tenantId))
        )
      )
      .limit(1);
    if (!area) throw new NotFoundException('Area not found');
    return area;
  }

  async findByLocation(locationId: string, tenantId: string) {
    return this.db
      .select()
      .from(schema.areas)
      .where(
        and(
          eq(schema.areas.locationId, locationId),
          eq(schema.areas.isActive, true),
          inArray(schema.areas.locationId, this.tenantLocationIds(tenantId))
        )
      )
      .orderBy(asc(schema.areas.displayOrder), asc(schema.areas.name));
  }

  async findAll(tenantId: string) {
    return this.db
      .select()
      .from(schema.areas)
      .where(inArray(schema.areas.locationId, this.tenantLocationIds(tenantId)))
      .orderBy(desc(schema.areas.createdAt));
  }

  async update(
    id: string,
    data: Partial<{
      name: string;
      code: string;
      type: string;
      displayOrder: number;
      settings: Record<string, unknown>;
      isActive: boolean;
    }>,
    tenantId: string
  ) {
    // The scope lives in the UPDATE's own WHERE rather than in a preceding
    // read-then-write: a foreign id simply matches no row and returns
    // undefined, which the controller surfaces as a 404.
    const [area] = await this.db
      .update(schema.areas)
      .set({ ...data, updatedAt: new Date() })
      .where(
        and(
          eq(schema.areas.id, id),
          inArray(schema.areas.locationId, this.tenantLocationIds(tenantId))
        )
      )
      .returning();
    if (!area) throw new NotFoundException('Area not found');
    return area;
  }

  async delete(id: string, tenantId: string) {
    const rows = await this.db
      .update(schema.areas)
      .set({ isActive: false, updatedAt: new Date() })
      .where(
        and(
          eq(schema.areas.id, id),
          inArray(schema.areas.locationId, this.tenantLocationIds(tenantId))
        )
      )
      .returning({ id: schema.areas.id });
    // A foreign id matches no row; 404 instead of a silent 204.
    if (rows.length === 0) throw new NotFoundException('Area not found');
  }
}
