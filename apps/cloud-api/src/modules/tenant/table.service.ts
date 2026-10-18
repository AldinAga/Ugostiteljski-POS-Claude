import { Injectable, NotFoundException } from '@nestjs/common';
import { Inject } from '@nestjs/common';
import * as schema from '../../database/schema';
import { eq, and, asc, inArray } from 'drizzle-orm';
import { validateTableSettings } from './table-settings';

/**
 * A cleared name arrives as null (or blank text) and must be stored as NULL, so the UI falls
 * back to "Sto N". Returning undefined for an absent name keeps drizzle from touching the
 * column, which is what a partial update that never mentioned the name needs.
 */
function normalizeName(name: string | null | undefined): string | null | undefined {
  if (name === undefined) return undefined;
  if (name === null) return null;
  return name.trim() || null;
}

/**
 * TENANT SCOPING HERE IS A TWO-HOP SUBQUERY.
 *
 * `tables` has no `tenant_id`. It hangs off an area, which hangs off a
 * location, which is where the tenant finally is. Until
 * `test/postgres/tenant-isolation.postgres.spec.ts` covered it, no method in
 * this file was scoped at all — not one — and nothing looked absent, because
 * there was no column on the row to filter on.
 *
 * Three independent audits converged on this file: it is one of only two
 * directly-read tables with no tenant column (the other was `areas`), its
 * controller read a client-supplied `areaId` and never the authenticated
 * principal, and it was the only tenant-owned service in the codebase that
 * mentioned `tenantId` nowhere.
 *
 * `updateStatus` is the one that made this urgent rather than merely wrong.
 * Table occupancy is written from the POS on every seat and every clear, and
 * that route carries no permission requirement either — a waiter has to be able
 * to use it. So this was a cross-tenant WRITE on a hot path, reachable by any
 * authenticated user who knew a table id.
 *
 * `tenantId` is REQUIRED on every method, not optional. Optional is what let
 * both this and the `areas` defect exist: a parameter introduced so existing
 * callers keep compiling is a parameter those callers never gain.
 */
@Injectable()
export class TableService {
  constructor(@Inject('DRIZZLE_DB') private db: any) {}

  /**
   * The areas this tenant owns, as a subquery: areas whose location belongs to
   * the tenant.
   *
   * A subquery rather than a join so every method keeps returning bare `tables`
   * rows — a join would nest them under a table key and change the shape of
   * responses this controller already serves, including the one the POS floor
   * plan reads.
   */
  private tenantAreaIds(tenantId: string) {
    return this.db
      .select({ id: schema.areas.id })
      .from(schema.areas)
      .innerJoin(schema.locations, eq(schema.areas.locationId, schema.locations.id))
      .where(eq(schema.locations.tenantId, tenantId));
  }

  async create(
    data: {
      areaId: string;
      number: number;
      name?: string | null;
      capacity?: number;
      status?: string;
      position?: Record<string, unknown>;
      settings?: Record<string, unknown>;
    },
    tenantId: string
  ) {
    // This lookup IS the authorization check. Unscoped it confirmed only that
    // the area EXISTS, which let one tenant add tables to another's floor plan.
    const [area] = await this.db
      .select({ id: schema.areas.id })
      .from(schema.areas)
      .innerJoin(schema.locations, eq(schema.areas.locationId, schema.locations.id))
      .where(and(eq(schema.areas.id, data.areaId), eq(schema.locations.tenantId, tenantId)))
      .limit(1);

    if (!area) {
      throw new NotFoundException('Area not found');
    }

    // Rejected before the insert so a bad size never reaches the row.
    const settings = validateTableSettings(data.settings);

    const [table] = await this.db
      .insert(schema.tables)
      .values({
        id: crypto.randomUUID(),
        areaId: data.areaId,
        number: data.number,
        name: normalizeName(data.name) ?? null,
        capacity: data.capacity || 4,
        status: data.status || 'available',
        position: data.position || {},
        settings: settings || {},
        isActive: true,
        createdAt: new Date(),
        updatedAt: new Date(),
      })
      .returning();
    return table;
  }

  async findById(id: string, tenantId: string) {
    const [table] = await this.db
      .select()
      .from(schema.tables)
      .where(
        and(eq(schema.tables.id, id), inArray(schema.tables.areaId, this.tenantAreaIds(tenantId)))
      )
      .limit(1);
    return table;
  }

  async findByArea(areaId: string, tenantId: string, activeOnly = false) {
    return this.db
      .select()
      .from(schema.tables)
      .where(
        and(
          eq(schema.tables.areaId, areaId),
          inArray(schema.tables.areaId, this.tenantAreaIds(tenantId)),
          activeOnly ? eq(schema.tables.isActive, true) : undefined
        )
      )
      .orderBy(asc(schema.tables.number));
  }

  async findByStatus(areaId: string, status: string, tenantId: string) {
    return this.db
      .select()
      .from(schema.tables)
      .where(
        and(
          eq(schema.tables.areaId, areaId),
          inArray(schema.tables.areaId, this.tenantAreaIds(tenantId)),
          eq(schema.tables.status, status as any),
          eq(schema.tables.isActive, true)
        )
      )
      .orderBy(asc(schema.tables.number));
  }

  async updateStatus(id: string, status: string, tenantId: string) {
    // The scope lives in the UPDATE's own WHERE, not in a preceding read: a
    // foreign id matches no row and returns undefined, which the controller
    // surfaces as a 404 rather than as a silent success.
    const [table] = await this.db
      .update(schema.tables)
      .set({ status: status as any, updatedAt: new Date() })
      .where(
        and(eq(schema.tables.id, id), inArray(schema.tables.areaId, this.tenantAreaIds(tenantId)))
      )
      .returning();
    return table;
  }

  async update(
    id: string,
    data: Partial<{
      number: number;
      name: string | null;
      capacity: number;
      position: Record<string, unknown>;
      settings: Record<string, unknown>;
      isActive: boolean;
    }>,
    tenantId: string
  ) {
    const set: Record<string, unknown> = { ...data, updatedAt: new Date() };
    if (data.settings) {
      // A size sent without a shape must still be held to the shape already stored on the row,
      // or a round table could be saved as 100x60 by a partial update. The read carries the
      // same tenant predicate as the update below; a foreign or missing id finds nothing and
      // falls through to the update, which then matches no row either.
      let storedShape: unknown;
      // Only an ABSENT shape falls back to the stored one. A shape of null or an unknown string
      // in the payload deliberately overrides it (and is treated as shapeless): update replaces
      // settings wholesale, so what the payload says is what will be stored.
      if ('size' in data.settings && data.settings.shape === undefined) {
        const [row] = await this.db
          .select({ settings: schema.tables.settings })
          .from(schema.tables)
          .where(
            and(
              eq(schema.tables.id, id),
              inArray(schema.tables.areaId, this.tenantAreaIds(tenantId))
            )
          )
          .limit(1);
        storedShape = (row?.settings as Record<string, unknown> | undefined)?.shape;
      }
      set.settings = validateTableSettings(data.settings, storedShape);
    }
    if ('name' in data) set.name = normalizeName(data.name);

    const [table] = await this.db
      .update(schema.tables)
      .set(set)
      .where(
        and(eq(schema.tables.id, id), inArray(schema.tables.areaId, this.tenantAreaIds(tenantId)))
      )
      .returning();
    return table;
  }

  async delete(id: string, tenantId: string) {
    await this.db
      .update(schema.tables)
      .set({ isActive: false, updatedAt: new Date() })
      .where(
        and(eq(schema.tables.id, id), inArray(schema.tables.areaId, this.tenantAreaIds(tenantId)))
      );
  }
}
