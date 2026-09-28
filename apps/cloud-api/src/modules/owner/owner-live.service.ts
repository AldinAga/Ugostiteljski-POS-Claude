import { Inject, Injectable, NotFoundException } from '@nestjs/common';
import { and, count, countDistinct, eq, inArray, isNotNull } from 'drizzle-orm';
import { NodePgDatabase } from 'drizzle-orm/node-postgres';
import * as schema from '../../database/schema';
import { DRIZZLE_DB } from '../../database/database.module';
import { LocationService } from '../tenant/location.service';

export interface OwnerLiveLocation {
  locationId: string;
  locationName: string;
  openTables: number;
  openGuestRequests: number;
}
export interface OwnerLiveView {
  generatedAt: string;
  locations: OwnerLiveLocation[];
  totals: { openTables: number; openGuestRequests: number };
}

/** An order still occupying its table (not closed/voided/cancelled/draft). */
const OPEN_ORDER_STATUSES = ['open', 'sent', 'in_progress', 'ready', 'served'] as const;

export function summarizeLive(
  locations: { id: string; name: string }[],
  tableCounts: { locationId: string; n: number }[],
  requestCounts: { locationId: string; n: number }[],
  generatedAt: string
): OwnerLiveView {
  const t = new Map(tableCounts.map((r) => [r.locationId, Number(r.n)]));
  const g = new Map(requestCounts.map((r) => [r.locationId, Number(r.n)]));
  const rows = locations.map((l) => ({
    locationId: l.id,
    locationName: l.name,
    openTables: t.get(l.id) ?? 0,
    openGuestRequests: g.get(l.id) ?? 0,
  }));
  return {
    generatedAt,
    locations: rows,
    totals: {
      openTables: rows.reduce((s, r) => s + r.openTables, 0),
      openGuestRequests: rows.reduce((s, r) => s + r.openGuestRequests, 0),
    },
  };
}

/**
 * Read-only "right now" counters for the owner dashboard. The location list
 * comes from the caller's tenant; a client-supplied locationId only narrows
 * that list and is rejected when it is not in it.
 */
@Injectable()
export class OwnerLiveService {
  constructor(
    @Inject(DRIZZLE_DB) private readonly db: NodePgDatabase<typeof schema>,
    private readonly locationService: LocationService
  ) {}

  async getLive(tenantId: string, locationId?: string): Promise<OwnerLiveView> {
    // Active only: a deactivated location is closed, so it must neither show up
    // on the dashboard nor be targetable by ?locationId (matches OwnerDigestService).
    const all: { id: string; name: string }[] = await this.locationService.findByTenant(
      tenantId,
      true
    );
    const scope = locationId ? all.filter((l) => l.id === locationId) : all;
    if (locationId && scope.length === 0) throw new NotFoundException('Lokacija nije pronađena');
    const ids = scope.map((l) => l.id);
    if (ids.length === 0) return summarizeLive([], [], [], new Date().toISOString());

    const tableCounts = await this.db
      .select({ locationId: schema.orders.locationId, n: countDistinct(schema.orders.tableId) })
      .from(schema.orders)
      .where(
        and(
          eq(schema.orders.tenantId, tenantId),
          inArray(schema.orders.locationId, ids),
          inArray(schema.orders.status, [...OPEN_ORDER_STATUSES]),
          isNotNull(schema.orders.tableId)
        )
      )
      .groupBy(schema.orders.locationId);

    const requestCounts = await this.db
      .select({ locationId: schema.guestRequests.locationId, n: count() })
      .from(schema.guestRequests)
      .where(
        and(
          eq(schema.guestRequests.tenantId, tenantId),
          inArray(schema.guestRequests.locationId, ids),
          eq(schema.guestRequests.status, 'open')
        )
      )
      .groupBy(schema.guestRequests.locationId);

    return summarizeLive(scope, tableCounts, requestCounts, new Date().toISOString());
  }
}
