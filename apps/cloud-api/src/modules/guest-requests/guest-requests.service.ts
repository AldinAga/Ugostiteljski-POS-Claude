import {
  BadRequestException,
  ConflictException,
  Inject,
  Injectable,
  Logger,
  NotFoundException,
  HttpException,
  HttpStatus,
  Optional,
} from '@nestjs/common';
import { and, asc, desc, eq, gte } from 'drizzle-orm';
import { NodePgDatabase } from 'drizzle-orm/node-postgres';
import * as schema from '../../database/schema';
import { DRIZZLE_DB } from '../../database/database.module';
import { CALL_WAITER_COOLDOWN_MS, isCallWaiterV2Enabled } from './guest-requests.flags';
import { GuestRequestsEventsService } from './guest-requests-events.service';
import type { GuestRequestType, GuestRequestView } from './guest-requests.types';
import { NotificationsService } from '../notifications/notifications.service';
import { OwnerRecipientsService } from '../notifications/owner-recipients.service';

/** How far back a guest sees its own requests: one dining visit, not the whole day. */
const GUEST_HISTORY_MS = 2 * 60 * 60 * 1000;

type GuestRequestRow = typeof schema.guestRequests.$inferSelect;

function labelOf(table: { number: number; name: string | null }): string {
  // Same rule as GuestService.redeemTableToken and pos-web's FloorPlan.
  return table.name?.trim() || `Sto ${table.number}`;
}

function toView(row: GuestRequestRow, tableLabel: string): GuestRequestView {
  return {
    id: row.id,
    locationId: row.locationId,
    tableId: row.tableId,
    tableLabel,
    type: row.type,
    status: row.status,
    createdAt: row.createdAt,
    acknowledgedAt: row.acknowledgedAt ?? null,
    acknowledgedBy: row.acknowledgedBy ?? null,
    closedAt: row.closedAt ?? null,
    closedReason: row.closedReason ?? null,
  };
}

@Injectable()
export class GuestRequestsService {
  private readonly logger = new Logger(GuestRequestsService.name);

  constructor(
    @Inject(DRIZZLE_DB) private readonly db: NodePgDatabase<typeof schema>,
    private readonly events: GuestRequestsEventsService,
    // Optional so the existing `new GuestRequestsService(db, events)` unit
    // tests keep working; in the Nest container both are always present.
    @Optional() private readonly notifications?: NotificationsService,
    @Optional() private readonly ownerRecipients?: OwnerRecipientsService
  ) {}

  /**
   * Idempotent per (table, type): the partial unique index on open rows is the
   * guard, not a prior SELECT. A losing insert (someone else's open row already
   * exists) falls through to reading that row. If that row was acknowledged in
   * the gap between our conflict and our read, the next attempt inserts a fresh
   * one, so two attempts always settle.
   */
  async createForTable(input: {
    tenantId: string;
    tableId: string;
    type: GuestRequestType;
  }): Promise<{ request: GuestRequestView; created: boolean }> {
    const table = await this.resolveTable(input.tenantId, input.tableId);
    if (isCallWaiterV2Enabled())
      await this.assertNotInCooldown(input.tenantId, input.tableId, input.type);

    for (let attempt = 0; attempt < 2; attempt += 1) {
      const [inserted] = await this.db
        .insert(schema.guestRequests)
        .values({
          tenantId: input.tenantId,
          locationId: table.locationId,
          tableId: input.tableId,
          type: input.type,
        })
        .onConflictDoNothing()
        .returning();
      if (inserted) {
        const request = toView(inserted, table.label);
        this.events.emitCreated({ tenantId: input.tenantId, request });
        // Fire-and-forget: the guest's tap must not wait on (or fail with) the
        // owner push. notifyCreated swallows and logs its own errors.
        void this.notifyCreated(input.tenantId, request);
        return { request, created: true };
      }

      const [existing] = await this.db
        .select()
        .from(schema.guestRequests)
        .where(
          and(
            eq(schema.guestRequests.tenantId, input.tenantId),
            eq(schema.guestRequests.tableId, input.tableId),
            eq(schema.guestRequests.type, input.type),
            eq(schema.guestRequests.status, 'open')
          )
        )
        .limit(1);
      if (existing) return { request: toView(existing, table.label), created: false };
    }
    throw new ConflictException('Zahtev trenutno nije moguće zabeležiti, pokušajte ponovo.');
  }

  /** Owner push for a newly created guest request. Never throws. */
  async notifyCreated(tenantId: string, request: GuestRequestView): Promise<void> {
    if (!this.notifications || !this.ownerRecipients) return;
    try {
      const recipientEmployeeIds = await this.ownerRecipients.resolve(tenantId);
      // An empty list would make dispatch fall back to every employee.
      if (recipientEmployeeIds.length === 0) return;
      const what = request.type === 'request_bill' ? 'traži račun' : 'poziva konobara';
      await this.notifications.raiseEvent({
        tenantId,
        eventType: 'guest.request_created',
        dedupKey: `guest.request_created:${request.id}`,
        locationId: request.locationId,
        title: `${request.tableLabel} ${what}`,
        body: `Zahtev gosta: ${request.tableLabel}`,
        payload: { guestRequestId: request.id, tableId: request.tableId, type: request.type },
        recipientEmployeeIds,
      });
    } catch (err) {
      this.logger.warn(
        `Failed to raise guest.request_created for ${request.id}: ${err instanceof Error ? err.message : String(err)}`
      );
    }
  }

  async listForTable(tenantId: string, tableId: string): Promise<GuestRequestView[]> {
    const table = await this.resolveTable(tenantId, tableId);
    const rows = await this.db
      .select()
      .from(schema.guestRequests)
      .where(
        and(
          eq(schema.guestRequests.tenantId, tenantId),
          eq(schema.guestRequests.tableId, tableId),
          gte(schema.guestRequests.createdAt, new Date(Date.now() - GUEST_HISTORY_MS))
        )
      )
      .orderBy(desc(schema.guestRequests.createdAt));
    return rows.map((row) => toView(row, table.label));
  }

  async listOpenForLocation(tenantId: string, locationId: string): Promise<GuestRequestView[]> {
    await this.assertLocationBelongsToTenant(locationId, tenantId);
    const rows = await this.db
      .select({
        request: schema.guestRequests,
        tableNumber: schema.tables.number,
        tableName: schema.tables.name,
      })
      .from(schema.guestRequests)
      .innerJoin(schema.tables, eq(schema.guestRequests.tableId, schema.tables.id))
      .where(
        and(
          eq(schema.guestRequests.tenantId, tenantId),
          eq(schema.guestRequests.locationId, locationId),
          eq(schema.guestRequests.status, 'open')
        )
      )
      .orderBy(asc(schema.guestRequests.createdAt));
    return rows.map((r) =>
      toView(r.request, labelOf({ number: r.tableNumber, name: r.tableName }))
    );
  }

  /**
   * The UPDATE is the claim: conditional on status='open' and on the caller's
   * tenant, with the returned row checked. Two waiters racing both run it, and
   * Postgres row locking lets exactly one match. The loser sees zero rows and is
   * told why with one follow-up read (404 when the id is not this tenant's, 409
   * when someone else already took it). No read-then-write status check.
   */
  async acknowledge(tenantId: string, id: string, employeeId: string): Promise<GuestRequestView> {
    const [claimed] = await this.db
      .update(schema.guestRequests)
      .set({ status: 'acknowledged', acknowledgedAt: new Date(), acknowledgedBy: employeeId })
      .where(
        and(
          eq(schema.guestRequests.id, id),
          eq(schema.guestRequests.tenantId, tenantId),
          eq(schema.guestRequests.status, 'open')
        )
      )
      .returning();

    if (!claimed) {
      const [existing] = await this.db
        .select({ id: schema.guestRequests.id })
        .from(schema.guestRequests)
        .where(and(eq(schema.guestRequests.id, id), eq(schema.guestRequests.tenantId, tenantId)))
        .limit(1);
      if (!existing) throw new NotFoundException('Zahtev nije pronađen.');
      throw new ConflictException('Zahtev je već preuzet');
    }

    const table = await this.resolveTable(tenantId, claimed.tableId);
    const request = toView(claimed, table.label);
    this.events.emitAcknowledged({ tenantId, request });
    return request;
  }

  /**
   * Waiter taps "Gotovo" after serving the table. Same claim shape as `acknowledge`: the UPDATE is
   * conditional on status='acknowledged' and on the tenant, and its returned row decides the
   * winner. Dark behind CALL_WAITER_V2_ENABLED: while off the route does not exist as far as a
   * client can tell (404), so nothing can reach the 'closed' status the old CHECK-free code never
   * wrote.
   */
  async close(tenantId: string, id: string): Promise<GuestRequestView> {
    if (!isCallWaiterV2Enabled()) throw new NotFoundException('Zahtev nije pronađen.');

    const [claimed] = await this.db
      .update(schema.guestRequests)
      .set({ status: 'closed', closedAt: new Date(), closedReason: 'done' })
      .where(
        and(
          eq(schema.guestRequests.id, id),
          eq(schema.guestRequests.tenantId, tenantId),
          eq(schema.guestRequests.status, 'acknowledged')
        )
      )
      .returning();

    if (!claimed) {
      const [existing] = await this.db
        .select({ id: schema.guestRequests.id })
        .from(schema.guestRequests)
        .where(and(eq(schema.guestRequests.id, id), eq(schema.guestRequests.tenantId, tenantId)))
        .limit(1);
      if (!existing) throw new NotFoundException('Zahtev nije pronađen.');
      throw new ConflictException('Zahtev nije u stanju za zatvaranje');
    }

    const table = await this.resolveTable(tenantId, claimed.tableId);
    const request = toView(claimed, table.label);
    this.events.emitClosed({ tenantId, request });
    return request;
  }

  /**
   * A guest may not re-send the same request right after a waiter took it. Reads the newest
   * acknowledgement for (tenant, table, type); the open-row unique index still owns idempotency,
   * this only adds the pause.
   */
  private async assertNotInCooldown(
    tenantId: string,
    tableId: string,
    type: GuestRequestType
  ): Promise<void> {
    const cutoff = new Date(Date.now() - CALL_WAITER_COOLDOWN_MS);
    const [recent] = await this.db
      .select({ acknowledgedAt: schema.guestRequests.acknowledgedAt })
      .from(schema.guestRequests)
      .where(
        and(
          eq(schema.guestRequests.tenantId, tenantId),
          eq(schema.guestRequests.tableId, tableId),
          eq(schema.guestRequests.type, type),
          gte(schema.guestRequests.acknowledgedAt, cutoff)
        )
      )
      .orderBy(desc(schema.guestRequests.acknowledgedAt))
      .limit(1);
    if (!recent?.acknowledgedAt) return;
    const retryAfterSeconds = Math.max(
      1,
      Math.ceil((recent.acknowledgedAt.getTime() + CALL_WAITER_COOLDOWN_MS - Date.now()) / 1000)
    );
    throw new HttpException(
      {
        statusCode: HttpStatus.TOO_MANY_REQUESTS,
        message: 'Konobar je upravo preuzeo vaš zahtev. Pokušajte ponovo za nekoliko sekundi.',
        retryAfterSeconds,
      },
      HttpStatus.TOO_MANY_REQUESTS
    );
  }

  /**
   * Table -> area -> location, filtered on the TOKEN's tenant: a foreign table is a 404.
   * Same active-table/active-area filter as GuestService.redeemTableToken -- a table or
   * area deactivated after the guest token was issued must not go on accepting requests.
   */
  private async resolveTable(
    tenantId: string,
    tableId: string
  ): Promise<{ locationId: string; label: string }> {
    const [row] = await this.db
      .select({
        number: schema.tables.number,
        name: schema.tables.name,
        tableActive: schema.tables.isActive,
        areaActive: schema.areas.isActive,
        locationId: schema.locations.id,
      })
      .from(schema.tables)
      .innerJoin(schema.areas, eq(schema.tables.areaId, schema.areas.id))
      .innerJoin(schema.locations, eq(schema.areas.locationId, schema.locations.id))
      .where(and(eq(schema.tables.id, tableId), eq(schema.locations.tenantId, tenantId)))
      .limit(1);
    if (!row || !row.tableActive || !row.areaActive) {
      throw new NotFoundException('Sto nije pronađen.');
    }
    return { locationId: row.locationId, label: labelOf(row) };
  }

  private async assertLocationBelongsToTenant(locationId: string, tenantId: string) {
    const [location] = await this.db
      .select({ id: schema.locations.id })
      .from(schema.locations)
      .where(and(eq(schema.locations.id, locationId), eq(schema.locations.tenantId, tenantId)))
      .limit(1);
    if (!location) throw new BadRequestException('Lokacija ne pripada ovom tenantu');
  }
}
