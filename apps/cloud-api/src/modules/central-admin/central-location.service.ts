import { Inject, Injectable } from '@nestjs/common';
import * as schema from '../../database/schema';
import { and, count, desc, eq, inArray, or, sql } from 'drizzle-orm';
import { DEVICE_ONLINE_THRESHOLD_MS } from './central-device.service';

export interface LocationListParams {
  /**
   * FILTER, not authorization — and this comment is the fix.
   *
   * The audit that swept every optional `tenantId` in this codebase had to stop
   * at each one and work out which it was, because the two are indistinguishable
   * by shape. Three endpoints had already shipped with no tenant scoping at all
   * because a parameter that looked like this one was in fact the missing kind.
   *
   * This route serves the `central_admin_users` principal behind
   * `CentralAuthGuard`, which verifies a JWT signed with a SEPARATE secret
   * (`CENTRAL_JWT_SECRET`) and requires `scope === 'central_admin'`. A tenant
   * employee's token fails signature verification there; `request.tenantId` is
   * never set on these routes. Absent means ALL TENANTS, by design.
   *
   * So this one stays optional. Do not "fix" it to required.
   */
  tenantId?: string;
  /** Free-text search over location name / tenant name / city. */
  q?: string;
  page?: number;
  pageSize?: number;
}

/**
 * Handles `/central/locations?tenantId=&q=`.
 *
 * WHY NOT REUSE `LocationController`/`LocationService`
 * (apps/cloud-api/src/modules/tenant/location.controller.ts): that surface is
 * tenant-scoped by construction — its reads take the tenant from `request.tenantId`
 * set by the tenant-JWT guard chain, and its writes enforce tenant-employee
 * permissions. A central admin is not a tenant employee and this view deliberately
 * spans ALL tenants, so that controller is not directly reusable. This is the same
 * shape CentralDeviceService already solved: a NEW read-only cross-tenant query over
 * the SAME `locations` table — no new schema, and no location create/update/delete
 * logic duplicated here (that stays in the tenant module).
 *
 * Display names come from a real LEFT JOIN in the page query itself, so `q` can match
 * a tenant name in the database over the whole table (a match on page 4 is found from
 * page 1, and `total`/`totalPages` describe the filtered set).
 *
 * Gateway health is resolved with ONE extra statement for the whole page — an
 * `IN (…)` over the page's location ids — not one lookup per row. Three statements
 * per request total (page + count + gateways), independent of `pageSize`.
 */
@Injectable()
export class CentralLocationService {
  constructor(@Inject('DRIZZLE_DB') private readonly db: any) {}

  async list(params: LocationListParams) {
    const page = Math.max(params.page ?? 1, 1);
    const pageSize = Math.min(Math.max(params.pageSize ?? 50, 1), 200);
    const offset = (page - 1) * pageSize;

    const predicate = this.buildPredicate(params);

    const rows = await this.db
      .select({
        location: schema.locations,
        tenantName: schema.tenants.name,
      })
      .from(schema.locations)
      .leftJoin(schema.tenants, eq(schema.tenants.id, schema.locations.tenantId))
      .where(predicate)
      .orderBy(desc(schema.locations.createdAt))
      .limit(pageSize)
      .offset(offset);

    // Same joins + predicate as the page query, so `total` describes exactly the
    // set the table is paging through.
    const [totalRow] = await this.db
      .select({ value: count() })
      .from(schema.locations)
      .leftJoin(schema.tenants, eq(schema.tenants.id, schema.locations.tenantId))
      .where(predicate);
    const total = Number(totalRow?.value ?? 0);

    const locationIds = rows.map((row: any) => row.location.id);
    const gatewayStatusById = await this.loadGatewayStatuses(locationIds);

    const data = rows.map((row: any) =>
      this.toView(row.location, row.tenantName ?? undefined, gatewayStatusById.get(row.location.id))
    );

    return {
      data,
      total,
      page,
      pageSize,
      totalPages: Math.max(1, Math.ceil(total / pageSize)),
    };
  }

  private buildPredicate(params: LocationListParams) {
    const filters: any[] = [];
    if (params.tenantId) filters.push(eq(schema.locations.tenantId, params.tenantId));

    if (params.q) {
      const term = `%${params.q}%`;
      filters.push(
        or(
          sql`${schema.locations.name} ILIKE ${term}`,
          sql`${schema.tenants.name} ILIKE ${term}`,
          // `locations.address` is jsonb; the city lives at `address->>'city'`, so the
          // search runs in the database rather than over the returned page.
          sql`${schema.locations.address}->>'city' ILIKE ${term}`
        )
      );
    }

    if (filters.length === 0) return undefined;
    return filters.length === 1 ? filters[0] : and(...filters);
  }

  /**
   * One statement for the whole page: every `site_gateway` device belonging to any of
   * the page's locations. If a location somehow has more than one gateway the freshest
   * `last_seen_at` wins, which is the honest "is this site reachable" answer.
   */
  private async loadGatewayStatuses(
    locationIds: string[]
  ): Promise<Map<string, 'ONLINE' | 'OFFLINE'>> {
    const byLocation = new Map<string, 'ONLINE' | 'OFFLINE'>();
    if (locationIds.length === 0) return byLocation;

    const gateways = await this.db
      .select({
        locationId: schema.devices.locationId,
        status: schema.devices.status,
        lastSeenAt: schema.devices.lastSeenAt,
      })
      .from(schema.devices)
      .where(
        and(
          eq(schema.devices.deviceType, 'site_gateway'),
          inArray(schema.devices.locationId, locationIds)
        )
      );

    for (const gateway of gateways) {
      if (!gateway.locationId) continue;
      // A revoked gateway is not a live gateway; it must never read as ONLINE.
      const status =
        gateway.status === 'revoked' ? 'OFFLINE' : this.deriveOnlineStatus(gateway.lastSeenAt);
      const existing = byLocation.get(gateway.locationId);
      if (existing !== 'ONLINE') byLocation.set(gateway.locationId, status);
    }

    return byLocation;
  }

  private deriveOnlineStatus(lastSeenAt: Date | string | null | undefined): 'ONLINE' | 'OFFLINE' {
    if (!lastSeenAt) return 'OFFLINE';
    const seenAt =
      lastSeenAt instanceof Date ? lastSeenAt.getTime() : new Date(lastSeenAt).getTime();
    if (Number.isNaN(seenAt)) return 'OFFLINE';
    return Date.now() - seenAt <= DEVICE_ONLINE_THRESHOLD_MS ? 'ONLINE' : 'OFFLINE';
  }

  private toView(
    location: any,
    tenantName: string | undefined,
    gatewayStatus: 'ONLINE' | 'OFFLINE' | undefined
  ) {
    const address = (location.address ?? {}) as Record<string, unknown>;
    const asText = (value: unknown): string | null =>
      typeof value === 'string' && value.length > 0 ? value : null;

    return {
      id: location.id,
      tenantId: location.tenantId,
      tenantName,
      displayName: location.name,
      code: location.code ?? null,
      timezone: location.timezone,
      addressLine: asText(address.street) ?? asText(address.line1),
      city: asText(address.city),
      country: asText(address.country),
      // `locations` has a boolean `is_active`, not the four-value technical status the
      // admin UI models. Only the two states the column can actually express are
      // reported; MAINTENANCE/LOCKED have no backing column and are never invented.
      technicalStatus: location.isActive ? 'ACTIVE' : 'DECOMMISSIONED',
      // undefined (not a guess) when the location has no site_gateway device at all.
      gatewayStatus,
      createdAt: location.createdAt,
      updatedAt: location.updatedAt,
    };
  }
}
