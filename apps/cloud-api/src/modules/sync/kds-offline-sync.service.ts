import {
  BadRequestException,
  HttpException,
  HttpStatus,
  Inject,
  Injectable,
  Logger,
  Optional,
  ServiceUnavailableException,
} from '@nestjs/common';
import { and, eq, isNotNull } from 'drizzle-orm';
import * as schema from '../../database/schema';
import { KdsService } from '../kds/kds.service';
import { getStationSlaThresholds } from '../kds/kds-sla.util';
import { LicenceStateService } from '../licence/licence-state.service';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const ISO_UTC_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?Z$/;
const FUTURE_TOLERANCE_MS = 5 * 60_000;
/** An event older than this at receipt makes no order:ready push or SLA alarm (contract §6). */
const STALE_EVENT_MS = 120_000;
/** How long a sent line may wait for its kitchen ticket before the bump is answered for good. */
const TICKET_WAIT_MS = 10 * 60_000;
/** Order of an item's internal kitchen states: the state only moves forward. */
const RANK: Record<string, number> = { queued: 0, preparing: 1, ready: 2, completed: 3 };

/**
 * What a `kds.item.bumped.offline` event came to (contract: docs/superpowers/specs/
 * 2026-12-22-kds-offline-sync-cloud-contract.md). `accepted` carries the optional note
 * (`already_applied`, `superseded`); `ignored` and `rejected` carry the reason code. The gateway
 * re-reads the order's snapshot when `snapshotRequired` is set.
 */
export type KdsBumpOutcome =
  | { status: 'accepted'; reason?: string; snapshotRequired?: boolean }
  | { status: 'ignored' | 'rejected'; reason: string; snapshotRequired: boolean };

/**
 * Cloud side of the Site Gateway's offline kitchen bumps. Tenant and location come from the
 * authenticated device, never from the payload: an order of another tenant or of a sibling
 * location is answered exactly like one that does not exist (`order_not_found`).
 *
 * Idempotency: the same eventId is deduplicated by sync_inbox_events (SyncService); a different
 * eventId for a bump the cloud already holds finds the item at or past the target state and is
 * `accepted` as `already_applied` / `superseded`, so no separate business-key table is needed.
 */
@Injectable()
export class KdsOfflineSyncService {
  private readonly logger = new Logger(KdsOfflineSyncService.name);

  constructor(
    @Inject('DRIZZLE_DB') private readonly db: any,
    private readonly kds: KdsService,
    // Optional only so hand-built specs compile; the module always provides it.
    @Optional() private readonly licence?: LicenceStateService
  ) {}

  /**
   * Licence gate shared by the bump and the two mirror reads (same 402 bodies as LicenceGuard):
   * no licence or a blocked one (suspended/revoked/cancelled) holds; a genuine expiry still reads.
   * Returns true under a genuine expiry.
   */
  private async assertReadable(tenantId: string): Promise<boolean> {
    if (!this.licence) return false;
    const licence = await this.licence.getForTenant(tenantId);
    if (licence.state === 'NONE') {
      throw new HttpException(
        { statusCode: 402, message: 'Nema aktivne licence.', code: 'no_entitlement' },
        HttpStatus.PAYMENT_REQUIRED
      );
    }
    if (licence.state === 'EXPIRED' && licence.reason !== 'expired') {
      throw new HttpException(
        {
          statusCode: 402,
          message: 'Licenca je blokirana.',
          code: 'licence_blocked',
          reason: licence.reason ?? 'unknown',
        },
        HttpStatus.PAYMENT_REQUIRED
      );
    }
    return licence.state === 'EXPIRED';
  }

  /** Stations, tables, areas and product routing of the device's location (gateway mirror). */
  async getMirror(tenantId: string, locationId: string) {
    await this.assertReadable(tenantId);
    const stations = await this.kds.listStations(locationId, tenantId);
    const areaRows = await this.db
      .select({ id: schema.areas.id, name: schema.areas.name })
      .from(schema.areas)
      .innerJoin(schema.locations, eq(schema.areas.locationId, schema.locations.id))
      .where(
        and(
          eq(schema.areas.locationId, locationId),
          eq(schema.locations.tenantId, tenantId),
          eq(schema.areas.isActive, true)
        )
      );
    const tableRows = await this.db
      .select({
        id: schema.tables.id,
        name: schema.tables.name,
        number: schema.tables.number,
        areaId: schema.tables.areaId,
      })
      .from(schema.tables)
      .innerJoin(schema.areas, eq(schema.tables.areaId, schema.areas.id))
      .innerJoin(schema.locations, eq(schema.areas.locationId, schema.locations.id))
      .where(
        and(
          eq(schema.areas.locationId, locationId),
          eq(schema.locations.tenantId, tenantId),
          eq(schema.tables.isActive, true)
        )
      );
    const routing = await this.db
      .select({ productId: schema.products.id, kitchenStation: schema.products.kitchenStation })
      .from(schema.products)
      .where(
        and(eq(schema.products.tenantId, tenantId), isNotNull(schema.products.kitchenStation))
      );
    return {
      fetchedAt: new Date().toISOString(),
      stations: stations.map((s: any) => {
        const t = getStationSlaThresholds(s);
        return {
          id: s.id,
          code: s.code,
          name: s.name,
          isActive: s.isActive,
          displayOrder: s.displayOrder,
          slaWarningSeconds: t.warningSeconds,
          slaCriticalSeconds: t.criticalSeconds,
        };
      }),
      tables: tableRows,
      areas: areaRows,
      productRouting: routing,
    };
  }

  /** Every active station's board plus Expo, read-only (no SLA alarm is claimed). */
  async getBoards(tenantId: string, locationId: string) {
    await this.assertReadable(tenantId);
    const stations = await this.kds.listStations(locationId, tenantId);
    const boards: Record<string, unknown> = {};
    for (const s of stations) {
      boards[s.id] = await this.kds.getBoard({
        locationId,
        stationId: s.id,
        tenantId,
        readOnly: true,
      });
    }
    const expo = await this.kds.getExpo({ locationId, tenantId });
    return { fetchedAt: new Date().toISOString(), boards, expo };
  }

  async applyBump(
    tenantId: string,
    deviceLocationId: string,
    payload: Record<string, unknown>,
    now: Date = new Date()
  ): Promise<KdsBumpOutcome> {
    const bad = (reason: string): KdsBumpOutcome => ({
      status: 'rejected',
      reason,
      snapshotRequired: false,
    });

    const { orderId, orderItemId, toStatus, occurredAt, baseRevision } = payload;
    if (
      typeof orderId !== 'string' ||
      !UUID_RE.test(orderId) ||
      typeof orderItemId !== 'string' ||
      !UUID_RE.test(orderItemId) ||
      (toStatus !== 'preparing' && toStatus !== 'ready') ||
      typeof occurredAt !== 'string' ||
      !ISO_UTC_RE.test(occurredAt) ||
      Number.isNaN(Date.parse(occurredAt)) ||
      !Number.isInteger(baseRevision) ||
      (baseRevision as number) < 0
    ) {
      return bad('invalid_payload');
    }

    // A wrong gateway clock must not lose a real bump: the state is applied, only the time is
    // not trusted (contract r3, point 6). The reason tells the gateway it was adjusted.
    const skewed = Date.parse(occurredAt) > now.getTime() + FUTURE_TOLERANCE_MS;

    // A held event (blocked licence, no licence) answers HTTP 402 and writes nothing, so the
    // gateway keeps it queued and resends it when the licence is back (contract r3, point 7).
    // A genuine expiry still applies, as PATCH /kds/items/:id/bump does after #302.
    const expired = await this.assertReadable(tenantId);

    const notFound: KdsBumpOutcome = {
      status: 'rejected',
      reason: 'order_not_found',
      snapshotRequired: false,
    };
    const [order] = await this.db
      .select({ id: schema.orders.id, locationId: schema.orders.locationId })
      .from(schema.orders)
      .where(and(eq(schema.orders.id, orderId), eq(schema.orders.tenantId, tenantId)))
      .limit(1);
    if (!order || order.locationId !== deviceLocationId) return notFound;

    const read = async () => {
      const [row] = await this.db
        .select({
          status: schema.productionTicketItems.status,
          ticketOrderId: schema.productionTickets.sourceOrderId,
        })
        .from(schema.productionTicketItems)
        .innerJoin(
          schema.productionTickets,
          eq(schema.productionTicketItems.productionTicketId, schema.productionTickets.id)
        )
        .where(
          and(
            eq(schema.productionTicketItems.sourceOrderItemId, orderItemId),
            // Tenant and location on the ticket itself, not only on the order we looked up first.
            eq(schema.productionTickets.tenantId, tenantId),
            eq(schema.productionTickets.locationId, deviceLocationId)
          )
        )
        .limit(1);
      return row as { status: string; ticketOrderId: string } | undefined;
    };

    const item = await read();
    if (!item) {
      // The order is on the cloud, but its kitchen ticket is not yet: the order.sent_to_kitchen
      // event has not been applied (or is still in flight). Answering rejected would lose a real
      // bump for good, so this is a retry (503); a line that is not on that order at all is final.
      const [line] = await this.db
        .select({ id: schema.orderItems.id, sentAt: schema.orderItems.sentAt })
        .from(schema.orderItems)
        .where(and(eq(schema.orderItems.id, orderItemId), eq(schema.orderItems.orderId, orderId)))
        .limit(1);
      if (!line) return notFound;
      // The wait for the ticket is bounded: a line that was never sent, or was sent long ago and
      // still has no ticket (no station takes it), will never get one, so retrying forever would
      // wedge the gateway's outbox. The gateway re-reads the snapshot instead.
      const sentAgeMs = line.sentAt ? now.getTime() - new Date(line.sentAt).getTime() : Infinity;
      if (sentAgeMs <= TICKET_WAIT_MS)
        throw new ServiceUnavailableException('kds_ticket_not_ready');
      return { status: 'rejected', reason: 'no_kitchen_ticket', snapshotRequired: true };
    }
    if (item.ticketOrderId !== orderId) return notFound;
    if (item.status === 'cancelled') {
      return { status: 'rejected', reason: 'item_cancelled', snapshotRequired: true };
    }

    const verdict = this.compare(item.status, toStatus);
    if (verdict) return verdict;

    try {
      // An event already old when it arrives was seen by the kitchen locally: no order:ready push
      // and no SLA alarm for it (contract §6). Under a genuine expiry nobody is notified either.
      const stale = !skewed && now.getTime() - Date.parse(occurredAt) > STALE_EVENT_MS;
      await this.kds.bumpItem(
        orderItemId,
        { orderId, toStatus },
        tenantId,
        { locationId: deviceLocationId, allowClosedOrder: true },
        { quiet: stale || expired, suppressOrderReady: stale }
      );
      return skewed ? { status: 'accepted', reason: 'clock_skew' } : { status: 'accepted' };
    } catch (err) {
      if (!(err instanceof BadRequestException)) throw err;
      // Lost a race, or the order is closed/cancelled: re-read to say what is true now.
      const after = await read();
      if (after) {
        if (after.status === 'cancelled') {
          return { status: 'rejected', reason: 'item_cancelled', snapshotRequired: true };
        }
        const again = this.compare(after.status, toStatus);
        if (again) return again;
      }
      this.logger.warn(`Offline bump ignored: ${(err as Error).message}`);
      return { status: 'ignored', reason: 'transition_not_allowed', snapshotRequired: true };
    }
  }

  /** Same state or ahead of it: nothing to apply. Null means the bump is still to be applied. */
  private compare(current: string, target: string): KdsBumpOutcome | null {
    if (current === target) return { status: 'accepted', reason: 'already_applied' };
    const cur = RANK[current];
    if (cur === undefined) {
      return { status: 'ignored', reason: 'transition_not_allowed', snapshotRequired: true };
    }
    if (cur > RANK[target]) {
      return { status: 'accepted', reason: 'superseded', snapshotRequired: true };
    }
    return null;
  }
}
