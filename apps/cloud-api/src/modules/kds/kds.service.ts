import { errorMessage, hasPgErrorCode } from '../../common/errors';
import {
  BadRequestException,
  ConflictException,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { Inject } from '@nestjs/common';
import { eq, and, asc, inArray, isNull, sql } from 'drizzle-orm';
import * as schema from '../../database/schema';
import { KdsEventsService } from './kds-events.service';
import { deriveTicketStatus as deriveTicketStatusShared } from './production-ticket-status.util';
import { getStationSlaThresholds as getStationSlaThresholdsShared } from './kds-sla.util';
import { NotificationsService } from '../notifications/notifications.service';
import type { BusinessEvent } from '../notifications/notification-rule-engine.service';

const PG_UNIQUE_VIOLATION = '23505';

/**
 * Dozvoljene KDS FORWARD tranzicije statusa `ProductionTicketItem` (FAZA 3
 * §21-22). Kuhinja "bump-uje" napred: queued → preparing → ready (uz
 * dozvoljen skok queued → ready za brzu pripremu). `ready` ostaje terminalno
 * ZA OVU mapu — namerno nema `ready → preparing` ovde.
 *
 * Recall (FAZA 3 §27, `ready → preparing`) je jedini dozvoljeni izuzetak od
 * "ready je dead end", i implementiran je kao poseban metod (`recallItem`),
 * NE kao dodatni unos u ovoj mapi — vidi njegov doc-komentar za zašto je to
 * bitno za "emit exactly once" garanciju u `bumpItem`. Cancel (FAZA 3 §28-35)
 * takođe ne prolazi kroz ovu mapu: `OrderService.voidItem` postavlja
 * `ProductionTicketItem.status = 'cancelled'` direktno (cancel delta event),
 * jer je to POS-inicirana akcija na `order_items`, ne KDS bump.
 *
 * Interni statusi ('queued'/'preparing'/'ready') se mapiraju na spoljne/board
 * reči ('sent'/'preparing'/'ready') samo za 'queued' → 'sent' (istorijski
 * naziv iz `order_items.status`); 'preparing'/'ready' su ista reč na oba
 * nivoa, pa je ova mapa ključana direktno internim statusom.
 */
const KDS_ITEM_TRANSITIONS: Record<string, Set<string>> = {
  queued: new Set(['preparing', 'ready']),
  preparing: new Set(['ready']),
  ready: new Set([]),
};

const INTERNAL_TO_BOARD_STATUS: Record<string, string> = {
  queued: 'sent',
  preparing: 'preparing',
  ready: 'ready',
  completed: 'completed',
  cancelled: 'cancelled',
};

/** A value of the `order_status` Postgres enum — what `order_status_history` columns accept. */
type OrderStatus = (typeof schema.orderStatusEnum.enumValues)[number];

/**
 * Board/item labels (the values of INTERNAL_TO_BOARD_STATUS) translated to the ORDER enum,
 * for the `order_status_history` row a bump or recall writes. That table's columns are
 * `order_status`, which has no 'preparing' or 'completed': writing the item labels straight
 * in made every kitchen "Start" and every recall fail on Postgres with 22P02 (the fake-DB
 * unit tests check no enum, so it shipped). The service does not move `orders.status` on a
 * bump, so there is no real order transition to copy — this is the closest order-level
 * reading of what the kitchen did.
 */
const BOARD_TO_ORDER_STATUS: Record<string, OrderStatus> = {
  sent: 'sent',
  preparing: 'in_progress',
  ready: 'ready',
  completed: 'served',
  cancelled: 'cancelled',
};

/** Statusi narudžbi koje su vidljive na KDS board-u. */
const BOARD_ORDER_STATUSES = ['sent', 'in_progress'];

/** ProductionTicket statusi koji su relevantni za board (nisu završeni/otkazani). */
const BOARD_TICKET_STATUSES = ['queued', 'preparing', 'partially_ready', 'ready'];

/** ProductionTicketItem statusi koji se prikazuju na board-u (još nisu gotovi). */
const BOARD_ITEM_STATUSES = ['queued', 'preparing'];

/**
 * Koliko dugo posle `readyAt` se stavka i dalje prikazuje na board-u kao
 * "ready" (u posebnoj `readyItems` listi, ODVOJENO od aktivnih
 * queued/preparing stavki) tako da kuhinja ima realan prozor da je
 * recall-uje (FAZA 3 §27) ako je bump na 'ready' bio greška. Bez ovoga,
 * `getBoard`'s postojeći filter (§8: "ready item drops off the board") bi
 * uklonio stavku sa ekrana ODMAH kada postane ready, i recall dugme ne bi
 * imalo gde da se prikaže — kuhinja bi morala da zove/pipe drugu stanicu.
 * 5 minuta je izabrano kao razuman "još je na šanku/still on the pass"
 * prozor; van njega, stavka se i dalje MOŽE recall-ovati preko API-ja
 * (endpoint ne provjerava ovaj prozor — samo `getBoard`'s prikaz radi), samo
 * više nije prikazana na glavnom board-u.
 */
const RECALL_WINDOW_SECONDS = 300;

/**
 * SLA thresholds (FAZA 3 §39-41) — slice 2. "Core Faza 3 koristi jednostavne
 * stabilne thresholds" (§117): a single global warning/critical pair, used
 * whenever a station has no per-station override. Per-station overrides are
 * read from `kitchenStations.settings.slaWarningSeconds`/`slaCriticalSeconds`
 * (a jsonb column that already exists — no new table/migration needed for
 * this simple case; `production_sla_policies` as its own table is left for
 * the `kds.advanced_sla` entitlement work in §117, e.g. per-item/per-order-type
 * thresholds, which genuinely need a normalized table).
 *
 * Defaults picked as a generic middle ground between the spec's own two
 * worked examples (bar.coffee 180/300, kitchen.hot 900/1200) — operators
 * should override per-station via station settings for real tuning.
 *
 * The actual defaults and coercion logic live in `kds-sla.util.ts`, shared
 * with the analytics module's SLA breach report — see that file's doc
 * comment for why this must stay single-sourced.
 */

type SlaState = 'ok' | 'warning' | 'critical';

/**
 * Overall Expo state labels (FAZA 3 §54) — uppercase, distinct from the
 * lowercase internal ticket/item status lexicon used elsewhere in this file.
 */
const OVERALL_STATE_LABELS: Record<string, string> = {
  queued: 'QUEUED',
  preparing: 'IN_PROGRESS',
  partially_ready: 'PARTIALLY_READY',
  ready: 'READY',
  completed: 'COMPLETED',
  cancelled: 'CANCELLED',
};

/**
 * Narrows an item action to the caller's own location. Set from the authenticated terminal, never
 * from the request, and left empty for an employee session (whose reach is the tenant).
 */
export interface ItemScope {
  locationId?: string;
  /**
   * The offline gateway bumped an item before the bill was paid: a PAID/closed order stays on the
   * board while its items are in preparation (design V3), so that bump is applied. Voided and
   * cancelled orders are still refused.
   */
  allowClosedOrder?: boolean;
}

@Injectable()
export class KdsService {
  private readonly logger = new Logger(KdsService.name);

  constructor(
    @Inject('DRIZZLE_DB') private db: any,
    // Optional/default so existing `new KdsService(db)` unit tests keep
    // working unchanged; Nest DI always supplies the real singleton.
    private readonly events: KdsEventsService = new KdsEventsService(),
    // Optional — undefined in raw `new KdsService(db)` unit tests (only
    // `events` gets a default there); Nest DI always supplies the real
    // singleton via KdsModule's NotificationsModule import. Every call site
    // guards with `this.notifications?.` so the SLA producer is a no-op,
    // not a crash, when it's undefined.
    private readonly notifications?: NotificationsService
  ) {}

  // ---------------------------------------------------------------------------
  // Stanice (kitchen stations)
  // ---------------------------------------------------------------------------

  /** Lista stanica za lokaciju, sortirano po displayOrder. */
  async listStations(locationId: string, tenantId: string, includeInactive = false) {
    const predicates = [
      eq(schema.kitchenStations.locationId, locationId),
      eq(schema.kitchenStations.tenantId, tenantId),
    ];
    if (!includeInactive) predicates.push(eq(schema.kitchenStations.isActive, true));

    return this.db
      .select()
      .from(schema.kitchenStations)
      .where(and(...predicates))
      .orderBy(asc(schema.kitchenStations.displayOrder), asc(schema.kitchenStations.code));
  }

  /** Pronađi stanicu po ID-ju (opciono scoped na tenanta). */
  async findStation(id: string, tenantId: string) {
    const predicates = [
      eq(schema.kitchenStations.id, id),
      eq(schema.kitchenStations.tenantId, tenantId),
    ];
    const [station] = await this.db
      .select()
      .from(schema.kitchenStations)
      .where(and(...predicates))
      .limit(1);
    if (!station) throw new NotFoundException('Kuhinjska stanica nije pronađena');
    return station;
  }

  async createStation(data: {
    tenantId: string;
    locationId: string;
    code: string;
    name: string;
    displayOrder?: number;
    settings?: Record<string, unknown>;
    isActive?: boolean;
  }) {
    // Referentni integritet: lokacija mora da pripada tenantu.
    await this.assertLocationBelongsToTenant(data.locationId, data.tenantId);

    const now = new Date();
    try {
      const [station] = await this.db
        .insert(schema.kitchenStations)
        .values({
          id: crypto.randomUUID(),
          tenantId: data.tenantId,
          locationId: data.locationId,
          code: data.code,
          name: data.name,
          displayOrder: data.displayOrder ?? 0,
          settings: data.settings ?? {},
          isActive: data.isActive ?? true,
          createdAt: now,
          updatedAt: now,
        })
        .returning();

      if (!station) throw new BadRequestException('Nije moguće kreirati kuhinjsku stanicu');
      return station;
    } catch (err) {
      // Duplikat koda stanice na istoj lokaciji → 409 Conflict.
      if (this.isUniqueViolation(err)) {
        throw new ConflictException('Kuhinjska stanica sa ovim kodom već postoji na lokaciji');
      }
      throw err;
    }
  }

  async updateStation(
    id: string,
    data: {
      name?: string;
      displayOrder?: number;
      settings?: Record<string, unknown>;
      isActive?: boolean;
    },
    tenantId: string
  ) {
    // The read stays — it produces the 404 for a station that is not this
    // tenant's. But the UPDATE below carries the tenant as well, because a
    // read-then-write leaves the mutating statement itself unguarded, and
    // this codebase's rule for anything that mutates is that the statement
    // carries the condition (see PaymentService.closeCashSession).
    await this.findStation(id, tenantId);
    const set: Record<string, unknown> = {
      ...(data.name !== undefined ? { name: data.name } : {}),
      ...(data.displayOrder !== undefined ? { displayOrder: data.displayOrder } : {}),
      ...(data.settings !== undefined ? { settings: data.settings } : {}),
      ...(data.isActive !== undefined ? { isActive: data.isActive } : {}),
      updatedAt: new Date(),
    };

    const [updated] = await this.db
      .update(schema.kitchenStations)
      .set(set)
      .where(and(eq(schema.kitchenStations.id, id), eq(schema.kitchenStations.tenantId, tenantId)))
      .returning();
    return updated;
  }

  // ---------------------------------------------------------------------------
  // KDS board
  // ---------------------------------------------------------------------------

  /**
   * Board za jednu stanicu, čitan iz `ProductionTicket`/`ProductionTicketItem`
   * (FAZA 3 §10-20) — NE iz `order_items.status` direktno (§212.1 anti-pattern
   * zabrana). `order_items` ostaje POS-facing izvor istine za "šta je u
   * narudžbi"; ovo je KDS-facing izvor istine za "šta čeka/priprema se/gotovo
   * je na stanici upravo sada". Response oblik (BoardResponse) je namerno
   * nepromenjen u odnosu na pre-ticket implementaciju — kds-web ne zna niti
   * treba da zna da ispod postoji ticket domena.
   */
  async getBoard(params: {
    locationId: string;
    stationId: string;
    tenantId: string;
    businessDate?: string;
    /** true while the licence is EXPIRED: read the board without claiming SLA alerts. */
    readOnly?: boolean;
  }) {
    const station = await this.findStation(params.stationId, params.tenantId);
    if (station.locationId !== params.locationId) {
      throw new BadRequestException('Stanica ne pripada ovoj lokaciji');
    }
    const emptyThresholds = this.getStationSlaThresholds(station);
    const empty = {
      station: {
        id: station.id,
        code: station.code,
        name: station.name,
        slaWarningSeconds: emptyThresholds.warningSeconds,
        slaCriticalSeconds: emptyThresholds.criticalSeconds,
      },
      orders: [] as any[],
    };

    const ticketPredicates = [
      eq(schema.productionTickets.stationId, station.id),
      inArray(schema.productionTickets.status as any, BOARD_TICKET_STATUSES),
    ];
    ticketPredicates.push(eq(schema.productionTickets.tenantId, params.tenantId));

    const tickets = await this.db
      .select()
      .from(schema.productionTickets)
      .where(and(...ticketPredicates));
    if (!tickets.length) return empty;

    const orderIds = [...new Set(tickets.map((t: any) => t.sourceOrderId))];
    const orderRows = await this.db
      .select()
      .from(schema.orders)
      .where(inArray(schema.orders.id, orderIds as string[]));
    const ordersById = new Map(orderRows.map((o: any) => [o.id, o]));

    const relevantTickets = tickets.filter((t: any) => {
      const o: any = ordersById.get(t.sourceOrderId);
      if (!o) return false;
      if (!BOARD_ORDER_STATUSES.includes(o.status)) return false;
      if (params.businessDate && o.businessDate !== params.businessDate) return false;
      return true;
    });
    if (!relevantTickets.length) return empty;

    const ticketIds = relevantTickets.map((t: any) => t.id);
    const itemRows = await this.db
      .select()
      .from(schema.productionTicketItems)
      .where(inArray(schema.productionTicketItems.productionTicketId, ticketIds));

    const activeItemsByTicket = new Map<string, any[]>();
    // Recall support (FAZA 3 §27): a 'ready' item is normally gone from the
    // board (§8), but stays visible for a short grace window in its OWN list
    // (`readyItems`, never mixed into `items`) so a cook can recall a
    // mis-tapped bump without needing a separate Expo screen — see
    // RECALL_WINDOW_SECONDS' doc comment.
    const recentReadyItemsByTicket = new Map<string, any[]>();
    const nowMs = Date.now();
    for (const item of itemRows) {
      if (BOARD_ITEM_STATUSES.includes(item.status)) {
        const list = activeItemsByTicket.get(item.productionTicketId) ?? [];
        list.push(item);
        activeItemsByTicket.set(item.productionTicketId, list);
        continue;
      }
      if (
        item.status === 'ready' &&
        item.readyAt &&
        this.elapsedSeconds(item.readyAt, nowMs) <= RECALL_WINDOW_SECONDS
      ) {
        const list = recentReadyItemsByTicket.get(item.productionTicketId) ?? [];
        list.push(item);
        recentReadyItemsByTicket.set(item.productionTicketId, list);
      }
    }

    const tableIds = [...new Set(orderRows.map((o: any) => o.tableId).filter(Boolean))];
    const areaIds = [...new Set(orderRows.map((o: any) => o.areaId).filter(Boolean))];
    const tableRows = tableIds.length
      ? await this.db
          .select()
          .from(schema.tables)
          .where(inArray(schema.tables.id, tableIds as string[]))
      : [];
    const areaRows = areaIds.length
      ? await this.db
          .select()
          .from(schema.areas)
          .where(inArray(schema.areas.id, areaIds as string[]))
      : [];
    const tablesById = new Map(tableRows.map((t: any) => [t.id, t]));
    const areasById = new Map(areaRows.map((a: any) => [a.id, a]));

    const ticketsByOrder = new Map<string, any[]>();
    for (const ticket of relevantTickets) {
      // Prikaži ticket ako ima aktivnih (queued/preparing) stavki ILI bar
      // jednu nedavno-ready stavku (recall prozor) — inače je stvarno prazan
      // za ovaj board i preskačemo ga.
      if (!activeItemsByTicket.has(ticket.id) && !recentReadyItemsByTicket.has(ticket.id)) continue;
      const list = ticketsByOrder.get(ticket.sourceOrderId) ?? [];
      list.push(ticket);
      ticketsByOrder.set(ticket.sourceOrderId, list);
    }

    const now = new Date().getTime();
    const { warningSeconds, criticalSeconds } = this.getStationSlaThresholds(station);
    const rows: any[] = [];
    // Phase 6 §24 KDS producer: getBoard is the ONLY path that recomputes
    // slaState against wall-clock time (bumpItem only reacts to explicit
    // kitchen actions, so it can never *discover* a ticket that's stuck and
    // never gets bumped — see raiseTicketCriticalAlert's doc comment for the
    // full split of responsibility with bumpItem's recovery side).
    //
    // What is collected here is a CANDIDATE list, not a list of alerts to
    // send: an item qualifies only if it is critical right now AND its
    // persisted `slaAlertLevel` marker (already loaded on the row above — no
    // extra SELECT) says no alert is outstanding for it. Everything after the
    // render loop is skipped entirely when that list is empty, which is the
    // steady state for a board being polled every two seconds. See
    // claimAndRaiseCriticalCrossings for the claim itself.
    const criticalCandidates: {
      ticketItemId: string;
      params: Parameters<KdsService['raiseTicketCriticalAlert']>[0];
    }[] = [];
    for (const [orderId, orderTickets] of ticketsByOrder) {
      const o: any = ordersById.get(orderId);
      const table: any = o.tableId ? tablesById.get(o.tableId) : null;
      const area: any = o.areaId ? areasById.get(o.areaId) : null;

      const items: any[] = [];
      const readyItems: any[] = [];
      for (const ticket of orderTickets) {
        for (const item of activeItemsByTicket.get(ticket.id) ?? []) {
          const elapsedSeconds = this.elapsedSeconds(item.queuedAt ?? ticket.sentAt, now);
          const slaState = this.computeSlaState(elapsedSeconds, warningSeconds, criticalSeconds);
          items.push({
            id: item.sourceOrderItemId,
            productName: item.nameSnapshot,
            variantName: item.variantNameSnapshot ?? null,
            quantity: item.quantitySnapshot,
            status: INTERNAL_TO_BOARD_STATUS[item.status as string] ?? item.status,
            kitchenStation: station.code,
            note: item.noteSnapshot ?? null,
            seatNumber: item.seatNumberSnapshot ?? null,
            course: item.courseSnapshot,
            displayOrder: item.displayOrderSnapshot,
            sentAt: ticket.sentAt,
            elapsedSeconds,
            slaState,
            modifiers: (item.modifierSnapshot ?? []).map((m: any, idx: number) => ({
              id: `${item.id}-mod-${idx}`,
              name: m.name,
              quantity: m.quantity,
              priceDeltaMinor: m.priceDeltaMinor,
            })),
          });
          if (slaState === 'critical' && params.tenantId && !item.slaAlertLevel) {
            criticalCandidates.push({
              ticketItemId: item.id as string,
              params: {
                tenantId: params.tenantId,
                locationId: station.locationId as string,
                itemId: item.sourceOrderItemId as string,
                orderId: o.id as string,
                orderNumber: o.orderNumber as number,
                productName: item.nameSnapshot as string,
                stationCode: station.code as string,
                elapsedSeconds,
              },
            });
          }
        }
        // Recall lane (FAZA 3 §27) — same shape as `items` plus `readyAt` so
        // kds-web can show "ready Nm ago" and offer a Recall button. Never
        // merged into `items`: a ready item is NOT part of the active queue,
        // it's a distinct "just finished, still recallable" affordance.
        for (const item of recentReadyItemsByTicket.get(ticket.id) ?? []) {
          readyItems.push({
            id: item.sourceOrderItemId,
            productName: item.nameSnapshot,
            variantName: item.variantNameSnapshot ?? null,
            quantity: item.quantitySnapshot,
            status: 'ready',
            kitchenStation: station.code,
            note: item.noteSnapshot ?? null,
            seatNumber: item.seatNumberSnapshot ?? null,
            course: item.courseSnapshot,
            displayOrder: item.displayOrderSnapshot,
            sentAt: ticket.sentAt,
            readyAt: item.readyAt,
            elapsedSeconds: this.elapsedSeconds(item.readyAt, now),
            slaState: 'ok' as const,
            modifiers: (item.modifierSnapshot ?? []).map((m: any, idx: number) => ({
              id: `${item.id}-mod-${idx}`,
              name: m.name,
              quantity: m.quantity,
              priceDeltaMinor: m.priceDeltaMinor,
            })),
          });
        }
      }
      items.sort((a, b) => a.course - b.course || a.displayOrder - b.displayOrder);
      readyItems.sort((a, b) => a.course - b.course || a.displayOrder - b.displayOrder);

      rows.push({
        orderId: o.id,
        orderNumber: o.orderNumber,
        status: o.status,
        type: o.type,
        guestCount: o.guestCount,
        tableId: o.tableId,
        tableName: table ? (table.name ?? `Sto ${table.number}`) : null,
        areaName: area?.name ?? null,
        note: o.note,
        openedAt: o.openedAt,
        elapsedSeconds: this.elapsedSeconds(o.openedAt, now),
        slaState: this.worstSlaState(items.map((i) => i.slaState)),
        items,
        readyItems,
      });
    }
    rows.sort((a, b) => new Date(a.openedAt).getTime() - new Date(b.openedAt).getTime());

    // Best-effort — claimAndRaiseCriticalCrossings swallows its own errors,
    // but the catch is defensive against a future change there. A board read
    // must never fail because the alerting pipeline did.
    // An EXPIRED licence keeps the board readable but must stay a pure read: no claim (a write)
    // and no push/email from a lapsed restaurant.
    if (!params.readOnly) {
      await this.claimAndRaiseCriticalCrossings(criticalCandidates, params.tenantId).catch(
        () => {}
      );
    }

    return {
      station: {
        id: station.id,
        code: station.code,
        name: station.name,
        slaWarningSeconds: warningSeconds,
        slaCriticalSeconds: criticalSeconds,
      },
      orders: rows,
    };
  }

  // ---------------------------------------------------------------------------
  // Expo — cross-station aggregation (FAZA 3 §52-56)
  // ---------------------------------------------------------------------------

  /**
   * Expo view: per order, the status of EVERY production ticket across ALL
   * stations that order was sent to, plus a derived `overallState`/`allReady`
   * (FAZA 3 §52-54). This is intentionally a real-time computed query over
   * `production_tickets`/`production_ticket_items`, not a separate
   * materialized `ExpoOrderProjection` table (§53 explicitly allows this: "To
   * je projection, ne novi finansijski aggregate" — and at this data volume
   * (per-location active orders) a live aggregation of already-indexed
   * `production_tickets` rows is simple and always consistent, unlike a
   * projection table that would need its own rebuild/consistency story for a
   * `Deferred` item this slice doesn't want to take on). If this ever needs to
   * scale to very large numbers of concurrently active orders, promoting this
   * into `production_order_projections` (FAZA 3 §102) — updated in the same
   * transaction as `bumpItem` instead of recomputed on every read — is the
   * natural next step; nothing here is incompatible with that later move.
   */
  async getExpo(params: {
    locationId: string;
    tenantId: string;
    businessDate?: string;
    orderId?: string;
  }) {
    const orderPredicates = [
      eq(schema.orders.locationId, params.locationId),
      inArray(schema.orders.status as any, BOARD_ORDER_STATUSES),
    ];
    orderPredicates.push(eq(schema.orders.tenantId, params.tenantId));
    if (params.businessDate)
      orderPredicates.push(eq(schema.orders.businessDate, params.businessDate));
    if (params.orderId) orderPredicates.push(eq(schema.orders.id, params.orderId));

    const orderRows = await this.db
      .select()
      .from(schema.orders)
      .where(and(...orderPredicates));
    if (!orderRows.length) return { orders: [] };

    const orderIds = orderRows.map((o: any) => o.id);
    const ticketRows = await this.db
      .select()
      .from(schema.productionTickets)
      .where(inArray(schema.productionTickets.sourceOrderId, orderIds));
    if (!ticketRows.length) return { orders: [] }; // ništa poslato u kuhinju -> van Expo-a

    const stationIds = [...new Set(ticketRows.map((t: any) => t.stationId))];
    const stationRows = stationIds.length
      ? await this.db
          .select()
          .from(schema.kitchenStations)
          .where(inArray(schema.kitchenStations.id, stationIds as string[]))
      : [];
    const stationsById = new Map(stationRows.map((s: any) => [s.id, s]));

    const tableIds = [...new Set(orderRows.map((o: any) => o.tableId).filter(Boolean))];
    const areaIds = [...new Set(orderRows.map((o: any) => o.areaId).filter(Boolean))];
    const tableRows = tableIds.length
      ? await this.db
          .select()
          .from(schema.tables)
          .where(inArray(schema.tables.id, tableIds as string[]))
      : [];
    const areaRows = areaIds.length
      ? await this.db
          .select()
          .from(schema.areas)
          .where(inArray(schema.areas.id, areaIds as string[]))
      : [];
    const tablesById = new Map(tableRows.map((t: any) => [t.id, t]));
    const areasById = new Map(areaRows.map((a: any) => [a.id, a]));

    const ticketsByOrder = new Map<string, any[]>();
    for (const t of ticketRows) {
      const list = ticketsByOrder.get(t.sourceOrderId) ?? [];
      list.push(t);
      ticketsByOrder.set(t.sourceOrderId, list);
    }

    const results: any[] = [];
    for (const order of orderRows) {
      const tickets = ticketsByOrder.get(order.id);
      if (!tickets || !tickets.length) continue; // ništa poslato u kuhinju za ovu narudžbu

      const byStation = new Map<string, any[]>();
      for (const t of tickets) {
        const list = byStation.get(t.stationId) ?? [];
        list.push(t);
        byStation.set(t.stationId, list);
      }

      const stations = [...byStation.entries()]
        .map(([stationId, stationTickets]) => {
          const station: any = stationsById.get(stationId);
          const status = this.deriveAggregateStatus(stationTickets.map((t: any) => t.status));
          const queuedAts = stationTickets.map((t: any) => new Date(t.sentAt).getTime());
          const readyAts = stationTickets
            .filter((t: any) => t.readyAt)
            .map((t: any) => new Date(t.readyAt).getTime());
          return {
            stationId,
            stationCode: station?.code ?? null,
            stationName: station?.name ?? null,
            status,
            ticketCount: stationTickets.length,
            oldestQueuedAt: new Date(Math.min(...queuedAts)).toISOString(),
            readyAt: readyAts.length ? new Date(Math.max(...readyAts)).toISOString() : null,
          };
        })
        .sort((a, b) => (a.stationName ?? '').localeCompare(b.stationName ?? ''));

      const overallStatus = this.deriveAggregateStatus(stations.map((s) => s.status));
      const allReady = overallStatus === 'ready' || overallStatus === 'completed';
      const allQueuedAts = tickets.map((t: any) => new Date(t.sentAt).getTime());
      const stationReadyTimes = stations
        .filter((s) => s.readyAt)
        .map((s) => new Date(s.readyAt as string).getTime());

      const table: any = order.tableId ? tablesById.get(order.tableId) : null;
      const area: any = order.areaId ? areasById.get(order.areaId) : null;

      results.push({
        orderId: order.id,
        orderNumber: order.orderNumber,
        status: order.status,
        tableId: order.tableId ?? null,
        tableName: table ? (table.name ?? `Sto ${table.number}`) : null,
        areaName: area?.name ?? null,
        stations,
        overallState: OVERALL_STATE_LABELS[overallStatus] ?? overallStatus.toUpperCase(),
        allReady,
        oldestQueuedAt: new Date(Math.min(...allQueuedAts)).toISOString(),
        allReadyAt:
          allReady && stationReadyTimes.length
            ? new Date(Math.max(...stationReadyTimes)).toISOString()
            : null,
      });
    }

    results.sort(
      (a, b) => new Date(a.oldestQueuedAt).getTime() - new Date(b.oldestQueuedAt).getTime()
    );
    return { orders: results };
  }

  // ---------------------------------------------------------------------------
  // Stavke (bump + list)
  // ---------------------------------------------------------------------------

  /**
   * Bump-uj stavku na stanici: queued → preparing → ready. Menja
   * `ProductionTicketItem.status` (KDS-facing izvor istine) atomično u
   * transakciji, sa optimističkim zaključavanjem na narudžbi, i mirror-uje
   * isti prelaz na `order_items.status` radi POS-facing vidljivosti
   * (POS ekrani i dalje čitaju order_items — nepromenjeno u ovom slice-u).
   */
  async bumpItem(
    itemId: string,
    data: {
      orderId: string;
      toStatus: 'preparing' | 'ready';
      employeeId?: string;
      expectedRevision?: number;
    },
    tenantId: string,
    scope: ItemScope = {},
    /** quiet: no push/email side effects (expired licence: finish the work, notify nobody). */
    opts: {
      quiet?: boolean;
      /** Apply the state but emit no order:ready (an event the kitchen already saw locally). */
      suppressOrderReady?: boolean;
    } = {}
  ) {
    const toStatus = data.toStatus;
    // Populated inside the transaction only when a real transition happens,
    // so we know what/who to notify over WS *after* the commit succeeds.
    let changed: { tenantId: string; locationId: string; stationId: string } | null = null;
    // Populated only on the exact bump that makes EVERY station's tickets for
    // this order ready (Expo "ProductionOrderReady", FAZA 3 §55-56) — see the
    // comment at its computation below for why this fires exactly once.
    let orderReady: {
      tenantId: string;
      locationId: string;
      orderId: string;
      orderNumber: number;
      tableId: string | null;
      tableDisplayName: string | null;
    } | null = null;
    // Populated only when this bump moves an item OUT of the active board
    // (toStatus === 'ready') and it was in the 'critical' SLA state the
    // instant before the bump — see raiseTicketCriticalRecovered's doc
    // comment for why the recovery has to be detected here, not in getBoard.
    let criticalRecovered: { tenantId: string; locationId: string; itemId: string } | null = null;

    const result = await this.db.transaction(async (tx: any) => {
      const order = await this.ensureOrder(data.orderId, tx);
      // No `tenantId &&` guard: the parameter is required now, so the
      // comparison always runs. While it was optional this check simply
      // did not happen for a caller that omitted the tenant.
      if (order.tenantId !== tenantId) {
        throw new NotFoundException('Narudžba nije pronađena');
      }
      // A terminal is bound to one location: an order of another location of the same tenant is
      // answered exactly like one that does not exist.
      if (scope.locationId && order.locationId !== scope.locationId) {
        throw new NotFoundException('Narudžba nije pronađena');
      }
      const refused = scope.allowClosedOrder
        ? ['voided', 'cancelled']
        : ['closed', 'voided', 'cancelled'];
      if (refused.includes(order.status as string)) {
        throw new BadRequestException(
          `Narudžba je ${order.status} - nije moguće bump-ovati stavke`
        );
      }
      this.assertNotStale(order, data.expectedRevision);

      const [ticketItem] = await tx
        .select()
        .from(schema.productionTicketItems)
        .where(eq(schema.productionTicketItems.sourceOrderItemId, itemId))
        .limit(1);
      if (!ticketItem) throw new NotFoundException('Stavka nije pronađena u ovoj narudžbi');

      const [ticket] = await tx
        .select()
        .from(schema.productionTickets)
        .where(eq(schema.productionTickets.id, ticketItem.productionTicketId))
        .limit(1);
      if (!ticket || ticket.sourceOrderId !== data.orderId) {
        throw new NotFoundException('Stavka nije pronađena u ovoj narudžbi');
      }

      const current = ticketItem.status as string; // internal: queued|preparing|ready
      if (current === toStatus) {
        // Idempotentno: već u ciljnom statusu → ništa ne menjamo, ništa ne emitujemo.
        return this.getOrderDetail(data.orderId, tx);
      }
      const allowed = KDS_ITEM_TRANSITIONS[current];
      if (!allowed || !allowed.has(toStatus)) {
        const fromLabel = INTERNAL_TO_BOARD_STATUS[current] ?? current;
        throw new BadRequestException(`Nedozvoljen KDS prelazak stavke ${fromLabel} → ${toStatus}`);
      }

      const now = new Date();
      if (toStatus === 'ready') {
        // Was this item 'critical' the instant before this bump? Computed
        // from the item's own queuedAt/ticket.sentAt against the station's
        // thresholds — the same inputs getBoard() uses — so this can never
        // disagree with what the board would have shown a moment earlier.
        const [station] = await tx
          .select()
          .from(schema.kitchenStations)
          .where(eq(schema.kitchenStations.id, ticket.stationId))
          .limit(1);
        const { warningSeconds, criticalSeconds } = this.getStationSlaThresholds(station);
        const elapsedAtBump = this.elapsedSeconds(
          ticketItem.queuedAt ?? ticket.sentAt,
          now.getTime()
        );
        if (this.computeSlaState(elapsedAtBump, warningSeconds, criticalSeconds) === 'critical') {
          criticalRecovered = {
            tenantId: order.tenantId as string,
            locationId: order.locationId as string,
            itemId,
          };
        }
      }

      const itemSet: Record<string, unknown> = { status: toStatus, updatedAt: now };
      if (toStatus === 'preparing') itemSet.startedAt = now;
      if (toStatus === 'ready') itemSet.readyAt = now;
      // The UPDATE is the guard: it only applies while the item is still in the status the
      // transition was validated against, so a concurrent void (cancelled) or another bump cannot
      // be overwritten by this one (a voided item must never come back as preparing/ready).
      const moved = await tx
        .update(schema.productionTicketItems)
        .set(itemSet)
        .where(
          and(
            eq(schema.productionTicketItems.id, ticketItem.id),
            eq(schema.productionTicketItems.status, current as any)
          )
        )
        .returning({ id: schema.productionTicketItems.id });
      if (!moved || moved.length === 0) {
        throw new ConflictException(
          'Stavka je istovremeno izmenjena — osvežite podatke i pokušajte ponovo'
        );
      }

      // Mirror na order_items (POS-facing vidljivost) — POS ekrani i dalje
      // čitaju ovaj status, nepromenjeno.
      const orderItemSet: Record<string, unknown> = { status: toStatus, updatedAt: now };
      if (toStatus === 'ready') orderItemSet.readyAt = now;
      await tx
        .update(schema.orderItems)
        .set(orderItemSet)
        .where(and(eq(schema.orderItems.id, itemId), eq(schema.orderItems.orderId, data.orderId)));

      // Status ticket-a se izvodi iz stanja njegovih stavki (FAZA 3 §20),
      // ne postavlja se ručno.
      const siblings = await tx
        .select()
        .from(schema.productionTicketItems)
        .where(eq(schema.productionTicketItems.productionTicketId, ticket.id));
      const siblingStatuses = siblings.map((s: any) =>
        s.id === ticketItem.id ? toStatus : s.status
      );
      const derivedStatus = this.deriveTicketStatus(siblingStatuses);
      const ticketSet: Record<string, unknown> = {
        status: derivedStatus,
        updatedAt: now,
        version: sql`${schema.productionTickets.version} + 1`,
      };
      if (derivedStatus === 'preparing' && !ticket.firstStartedAt) ticketSet.firstStartedAt = now;
      if (derivedStatus === 'ready') ticketSet.readyAt = now;
      await tx
        .update(schema.productionTickets)
        .set(ticketSet)
        .where(eq(schema.productionTickets.id, ticket.id));

      // Expo cross-station "order ready" detection (FAZA 3 §55-56). Fires
      // exactly once: it only runs when THIS ticket's own derived status just
      // became fully 'ready' (not 'partially_ready') — and once a ticket is
      // fully ready, none of its items have any further allowed transition
      // (KDS_ITEM_TRANSITIONS.ready is empty), so this branch can never run
      // again for the same ticket. Combined with checking that every OTHER
      // station's ticket(s) for the order are already ready/completed/
      // cancelled, this branch is reached exactly once per order — on the
      // bump that makes the LAST remaining station ready, never earlier and
      // never again afterwards.
      if (derivedStatus === 'ready') {
        const siblingTickets = await tx
          .select()
          .from(schema.productionTickets)
          .where(eq(schema.productionTickets.sourceOrderId, ticket.sourceOrderId));
        const othersAllReady = siblingTickets
          .filter((t: any) => t.id !== ticket.id)
          .every((t: any) => ['ready', 'completed', 'cancelled'].includes(t.status as string));
        if (othersAllReady) {
          orderReady = {
            tenantId: order.tenantId as string,
            locationId: order.locationId as string,
            orderId: order.id as string,
            orderNumber: order.orderNumber as number,
            tableId: (order.tableId as string) ?? null,
            tableDisplayName: (ticket.tableDisplayNameSnapshot as string) ?? null,
          };
        }
      }

      // Record the kitchen transition in the order's status history, translated to the
      // order enum the column actually has (see BOARD_TO_ORDER_STATUS).
      await this.recordItemTransition(
        tx,
        data.orderId,
        INTERNAL_TO_BOARD_STATUS[current] ?? current,
        toStatus,
        data.employeeId,
        `KDS bump stavke ${itemId}`
      );

      await this.bumpRevision(data.orderId, tx, data.expectedRevision);

      changed = {
        tenantId: order.tenantId as string,
        locationId: order.locationId as string,
        stationId: ticket.stationId as string,
      };
      return this.getOrderDetail(data.orderId, tx);
    });

    if (changed) {
      // Fire-and-forget: WS push is a convenience on top of REST + polling,
      // never a correctness dependency, so we don't await/throw on it.
      this.notifyBoardChanged(changed).catch(() => {
        /* best-effort — REST response above already succeeded */
      });
    }
    if (orderReady && !opts.suppressOrderReady) {
      this.notifyOrderReady(orderReady).catch(() => {
        /* best-effort — REST response above already succeeded */
      });
    }
    if (criticalRecovered && !opts.quiet) {
      // Fire-and-forget for the same reason as notifyBoardChanged above —
      // raiseTicketCriticalRecovered already catches its own errors, this
      // is just defensive against a future change there.
      this.raiseTicketCriticalRecovered(criticalRecovered).catch(() => {});
    }
    return result;
  }

  /**
   * Recall (FAZA 3 §27): `ready → preparing` — the ONE exception to
   * `KDS_ITEM_TRANSITIONS.ready` being an empty set (i.e. a dead end). Used
   * when a cook mis-taps "ready" and needs the item back on the active board.
   *
   * Design decision (see docs/superpowers/specs/2026-08-18-production-ticket-model.md
   * §10 for the write-up this implements): recall targets `preparing`, not
   * `queued` — a recalled item is being re-worked, not re-queued from
   * scratch, and this matches FAZA 3 §27's own worked transition
   * (`READY → RECALLED/REOPENED → PREPARING`).
   *
   * **Why this can't break `bumpItem`'s "emit order:ready exactly once"
   * invariant:** that invariant's proof (see the comment above the
   * `if (derivedStatus === 'ready')` branch in `bumpItem`) rests entirely on
   * `ready` being a terminal state for the ticket ITEM inside
   * `KDS_ITEM_TRANSITIONS` — once every item transitions there, nothing in
   * that map can move it again, so the ticket-level 'ready' branch runs at
   * most once per ticket. Recall bypasses that map on purpose (it's a
   * different method, not a new entry in it), so it does NOT contradict that
   * proof — it just means the proof's premise ("once ready, an item's status
   * literally cannot change again") is no longer globally true across the
   * whole service, only within `bumpItem`'s own transition table.
   *
   * Recall explicitly RE-ARMS the exactly-once detection rather than trying
   * to "undo" a notification that may have already reached POS clients
   * (retracting a push notification a waiter already saw is its own can of
   * worms, and out of scope here): it clears `ticketItem.readyAt`, and
   * recomputes `ProductionTicket.status` via the same `deriveTicketStatus`
   * function `bumpItem` uses. If the ticket had been the one that made its
   * order "fully ready", it is no longer `ready` after this call (it derives
   * to `preparing` or `partially_ready`), so `ticket.readyAt` is cleared too.
   * The NEXT time this (or another) item on the ticket is genuinely
   * bump-ed to `ready` again, `bumpItem`'s `derivedStatus === 'ready'` branch
   * runs again — by then the ticket is back to a fresh non-ready state, so
   * this is a normal, correct re-fire, not a duplicate. Net effect: at most
   * one `order:ready` per "the order actually became ready" event, even
   * across a recall/re-ready cycle — never zero, never a stale duplicate for
   * the SAME readiness episode.
   */
  async recallItem(
    itemId: string,
    data: { orderId: string; employeeId?: string; expectedRevision?: number; reason?: string },
    tenantId: string,
    scope: ItemScope = {}
  ) {
    let changed: { tenantId: string; locationId: string; stationId: string } | null = null;

    const result = await this.db.transaction(async (tx: any) => {
      const order = await this.ensureOrder(data.orderId, tx);
      // No `tenantId &&` guard: the parameter is required now, so the
      // comparison always runs. While it was optional this check simply
      // did not happen for a caller that omitted the tenant.
      if (order.tenantId !== tenantId) {
        throw new NotFoundException('Narudžba nije pronađena');
      }
      // A terminal is bound to one location: an order of another location of the same tenant is
      // answered exactly like one that does not exist.
      if (scope.locationId && order.locationId !== scope.locationId) {
        throw new NotFoundException('Narudžba nije pronađena');
      }
      if (['closed', 'voided', 'cancelled'].includes(order.status as string)) {
        throw new BadRequestException(
          `Narudžba je ${order.status} - nije moguće recall-ovati stavke`
        );
      }
      this.assertNotStale(order, data.expectedRevision);

      const [ticketItem] = await tx
        .select()
        .from(schema.productionTicketItems)
        .where(eq(schema.productionTicketItems.sourceOrderItemId, itemId))
        .limit(1);
      if (!ticketItem) throw new NotFoundException('Stavka nije pronađena u ovoj narudžbi');

      const [ticket] = await tx
        .select()
        .from(schema.productionTickets)
        .where(eq(schema.productionTickets.id, ticketItem.productionTicketId))
        .limit(1);
      if (!ticket || ticket.sourceOrderId !== data.orderId) {
        throw new NotFoundException('Stavka nije pronađena u ovoj narudžbi');
      }

      const current = ticketItem.status as string;
      if (current !== 'ready') {
        const fromLabel = INTERNAL_TO_BOARD_STATUS[current] ?? current;
        throw new BadRequestException(
          `Recall je dozvoljen samo iz statusa ready (trenutni status: ${fromLabel})`
        );
      }

      const now = new Date();
      await tx
        .update(schema.productionTicketItems)
        .set({
          status: 'preparing',
          readyAt: null,
          recalledAt: now,
          recallReason: data.reason ?? null,
          recallCount: sql`${schema.productionTicketItems.recallCount} + 1`,
          version: sql`${schema.productionTicketItems.version} + 1`,
          updatedAt: now,
        })
        .where(eq(schema.productionTicketItems.id, ticketItem.id));

      // Mirror na order_items (POS-facing vidljivost) — item više nije ready.
      await tx
        .update(schema.orderItems)
        .set({ status: 'preparing', readyAt: null, updatedAt: now })
        .where(and(eq(schema.orderItems.id, itemId), eq(schema.orderItems.orderId, data.orderId)));

      // Re-derivuj status ticket-a (isto pravilo kao bumpItem) — "un-terminira"
      // ticket ako je bio ready, čime se re-arm-uje order:ready exactly-once
      // detekcija za sledeći stvarni ready prelaz (vidi doc-komentar iznad).
      const siblings = await tx
        .select()
        .from(schema.productionTicketItems)
        .where(eq(schema.productionTicketItems.productionTicketId, ticket.id));
      const siblingStatuses = siblings.map((s: any) =>
        s.id === ticketItem.id ? 'preparing' : s.status
      );
      const derivedStatus = deriveTicketStatusShared(siblingStatuses);
      const ticketSet: Record<string, unknown> = {
        status: derivedStatus,
        updatedAt: now,
        version: sql`${schema.productionTickets.version} + 1`,
      };
      // Ticket nije više ready (derivedStatus je preparing/partially_ready
      // pošto je bar jedna stavka opet 'preparing') — očisti readyAt tako da
      // sledeći put kad SVE stavke ponovo postanu ready, ticket.readyAt
      // ispravno odražava TAJ (drugi) trenutak, ne stari.
      ticketSet.readyAt = derivedStatus === 'ready' ? ticket.readyAt : null;
      await tx
        .update(schema.productionTickets)
        .set(ticketSet)
        .where(eq(schema.productionTickets.id, ticket.id));

      await this.recordItemTransition(
        tx,
        data.orderId,
        INTERNAL_TO_BOARD_STATUS[current] ?? current,
        'preparing',
        data.employeeId,
        `KDS recall stavke ${itemId}${data.reason ? `: ${data.reason}` : ''}`
      );

      await this.bumpRevision(data.orderId, tx, data.expectedRevision);

      changed = {
        tenantId: order.tenantId as string,
        locationId: order.locationId as string,
        stationId: ticket.stationId as string,
      };
      return this.getOrderDetail(data.orderId, tx);
    });

    if (changed) {
      this.notifyBoardChanged(changed).catch(() => {
        /* best-effort — REST response above already succeeded */
      });
    }
    return result;
  }

  /** Emits `KdsEventsService.boardChanged` for the affected station. */
  private async notifyBoardChanged(changed: {
    tenantId: string;
    locationId: string;
    stationId: string;
  }): Promise<void> {
    this.events.emitBoardChanged({
      tenantId: changed.tenantId,
      locationId: changed.locationId,
      stationId: changed.stationId,
    });
  }

  /** Emits `KdsEventsService.orderReady` — see `bumpItem`'s Expo detection above for the exactly-once guarantee. */
  private async notifyOrderReady(event: {
    tenantId: string;
    locationId: string;
    orderId: string;
    orderNumber: number;
    tableId: string | null;
    tableDisplayName: string | null;
  }): Promise<void> {
    this.events.emitOrderReady(event);
  }

  /**
   * Turns getBoard's CANDIDATE list (items that are critical right now and
   * whose in-memory `slaAlertLevel` was NULL when the board was read) into at
   * most one notification fan-out per genuine crossing.
   *
   * **Why this exists / what it replaced.** The previous version called
   * `raiseTicketCriticalAlert` unconditionally for every critical item on
   * every board read, and leaned on the notification engine's 300s cooldown
   * to "collapse repeats". That claim did not survive contact with the code:
   * the cooldown branch still runs `ensureRule` (a SELECT), still UPDATEs
   * `notification_events` to bump `occurrence_count`, and once the cooldown
   * lapses it dispatches to every active employee × channel. With 5 KDS
   * screens polling every 2s (plus the WS gateway's own `getBoard` calls in
   * `broadcastBoardChanged`/`sendSnapshot`), that is unbounded write traffic
   * produced by READS — and it made `occurrence_count`, which owner-mobile
   * shows as the "Nx ponovljeno" badge, count board polls instead of real
   * occurrences.
   *
   * **The claim.** A single conditional UPDATE over the candidate ids with
   * `sla_alert_level IS NULL` in the WHERE, returning the rows it actually
   * changed. Postgres serialises the concurrent UPDATEs on those rows, so if
   * five screens read the same board in the same instant, exactly ONE of them
   * gets the row back and therefore exactly one dispatches. No advisory lock,
   * no transaction, no extra SELECT — the marker column IS the crossing
   * record.
   *
   * **Yes, this writes from a read path — deliberately, and only on a
   * crossing.** The candidate list is empty on every poll where nothing new
   * has crossed (the marker is already set, so the JS pre-filter in getBoard
   * drops the item), and this method returns before touching the database in
   * that case. So the steady state of a polled board is zero writes and zero
   * notification calls; a write happens once, at the moment the crossing is
   * first observed. That is the minimum possible: a crossing is by definition
   * a state change, and the only way any process can tell poll #1 from poll
   * #500 is if that change is persisted somewhere. It is persisted on the
   * ticket item because that is the thing whose SLA state changed.
   *
   * **Why not a scheduled sweep instead.** There is no scheduler in
   * cloud-api — `@nestjs/schedule` is not a dependency, there is no `@Cron`
   * anywhere in `src/`, and `SubscriptionService.checkExpiry` (the usual
   * reference for "we already do this") is in fact called by nothing except
   * its own unit test. cloud-worker has BullMQ, but wiring a repeatable job
   * from there into KdsService means changes across app boundaries. Adding a
   * sweep here would produce another never-invoked method and silently kill
   * SLA alerting. Detection therefore stays where it can actually happen, and
   * the idempotency is what got fixed.
   */
  private async claimAndRaiseCriticalCrossings(
    candidates: {
      ticketItemId: string;
      params: Parameters<KdsService['raiseTicketCriticalAlert']>[0];
    }[],
    tenantId: string
  ): Promise<void> {
    // No notification pipeline (raw `new KdsService(db)` unit tests) → do not
    // burn the crossing marker on an alert that can never be delivered.
    if (!this.notifications || !candidates.length) return;

    let claimedIds: Set<string>;
    try {
      const claimed = await this.db
        .update(schema.productionTicketItems)
        .set({ slaAlertLevel: 'critical', slaAlertedAt: new Date() })
        .where(
          and(
            inArray(
              schema.productionTicketItems.id,
              candidates.map((c) => c.ticketItemId)
            ),
            isNull(schema.productionTicketItems.slaAlertLevel),
            // `production_ticket_items` carries no `tenant_id` of its own — the
            // tenant reaches it one hop up, through the owning
            // `production_tickets` row. The caller (getBoard) already scopes
            // its own reads by tenant, so today's candidates are always this
            // tenant's own items — but this claiming UPDATE is a mutating
            // statement in its own right (see this codebase's "claim, don't
            // check-then-write" rule), and it must not rely on every future
            // caller re-deriving that guarantee correctly. Same subquery
            // shape as AreaService.tenantLocationIds.
            inArray(
              schema.productionTicketItems.productionTicketId,
              this.db
                .select({ id: schema.productionTickets.id })
                .from(schema.productionTickets)
                .where(eq(schema.productionTickets.tenantId, tenantId))
            )
          )
        )
        .returning();
      claimedIds = new Set((claimed ?? []).map((r: any) => r.id));
    } catch (err) {
      this.logger.warn(`Failed to claim kds.ticket_critical crossings: ${errorMessage(err)}`);
      return;
    }

    // Awaited together (rather than N sequential awaits inside the render
    // loop) so a slow notification write cannot serialise the read path; the
    // list is bounded by the number of items that crossed on THIS read, which
    // is normally zero and at worst the board's item count once.
    await Promise.all(
      candidates
        .filter((c) => claimedIds.has(c.ticketItemId))
        .map((c) => this.raiseTicketCriticalAlert(c.params))
    );
  }

  /**
   * Notification-engine producer for `kds.ticket_critical` (Phase 6 §24,
   * catalog entry in DEFAULT_RULE_CATALOG). Reached only via
   * `claimAndRaiseCriticalCrossings`, i.e. only for an item whose
   * `sla_alert_level` marker this process just won the race to set — so one
   * call here means one real crossing into the critical SLA state, and
   * `notification_events.occurrence_count` counts crossings.
   *
   * The engine's own cooldown/dedup (§28) still applies on top and is still
   * useful — it is what pairs a later `recovered: true` firing back to this
   * alert — but correctness of "don't spam" no longer depends on it.
   */
  private async raiseTicketCriticalAlert(params: {
    tenantId: string;
    locationId: string;
    itemId: string;
    orderId: string;
    orderNumber: number;
    productName: string;
    stationCode: string;
    elapsedSeconds: number;
  }): Promise<void> {
    if (!this.notifications) return;
    const event: BusinessEvent = {
      tenantId: params.tenantId,
      eventType: 'kds.ticket_critical',
      dedupKey: `kds.ticket_critical:${params.itemId}`,
      locationId: params.locationId,
      title: `Kritičan ticket — ${params.productName}`,
      body: `Stavka "${params.productName}" (${params.stationCode}) na narudžbi #${params.orderNumber} čeka ${Math.round(params.elapsedSeconds / 60)} min — iznad kritičnog SLA praga.`,
      payload: {
        orderId: params.orderId,
        orderNumber: params.orderNumber,
        itemId: params.itemId,
        stationCode: params.stationCode,
        elapsedSeconds: params.elapsedSeconds,
      },
    };
    try {
      await this.notifications.raiseEvent(event);
    } catch (err) {
      this.logger.warn(
        `Failed to raise kds.ticket_critical for item ${params.itemId}: ${errorMessage(err)}`
      );
    }
  }

  /**
   * Recovery half of the `kds.ticket_critical` producer — see
   * `raiseTicketCriticalAlert`'s doc comment for why the CROSSING is
   * detected in `getBoard()`. The RECOVERY is the mirror case: unlike the
   * crossing (a passive function of elapsed time, invisible to any single
   * action), leaving the critical state only ever happens because the
   * kitchen actually bumps the item to 'ready' (elapsed time alone can
   * never make a ticket LESS critical) — so `bumpItem` is the one place
   * that can *know*, synchronously and for free, using the item's own
   * `queuedAt`/ticket `sentAt` timestamps it already has in hand, that the
   * item it just resolved had been critical the instant before this bump.
   * Polling `getBoard()` for the recovery instead would mean the item might
   * already be gone from the active board (bumped to ready) before any
   * subsequent poll could observe the "no longer critical" transition.
   */
  private async raiseTicketCriticalRecovered(params: {
    tenantId: string;
    locationId: string;
    itemId: string;
  }): Promise<void> {
    if (!this.notifications) return;
    try {
      await this.notifications.raiseEvent({
        tenantId: params.tenantId,
        eventType: 'kds.ticket_critical',
        dedupKey: `kds.ticket_critical:${params.itemId}`,
        locationId: params.locationId,
        title: 'Ticket više nije kritičan',
        recovered: true,
      });
    } catch (err) {
      this.logger.warn(
        `Failed to raise kds.ticket_critical recovery for item ${params.itemId}: ${errorMessage(err)}`
      );
    }
  }

  /**
   * Izvodi status ticket-a iz statusa njegovih stavki (FAZA 3 §20).
   * `cancelled`/`completed` grane su ovde radi kompletnosti state machine-a,
   * ali se u ovom slice-u nikad ne dostižu (cancel/recall/expo su Deferred).
   */
  private deriveTicketStatus(itemStatuses: string[]): string {
    return deriveTicketStatusShared(itemStatuses);
  }

  /**
   * Izvodi agregatni status iz niza statusa (FAZA 3 §52-54) — koristi se za
   * Expo agregaciju na dva nivoa: (a) po stanici, kombinujući statuse svih
   * ticket-a te stanice za jednu narudžbu (obično jedan, više ako je bilo više
   * "rundi"); i (b) preko svih stanica, kombinujući njihove već-agregirane
   * statuse u jedan overall status za narudžbu. Za razliku od
   * `deriveTicketStatus` (item-status → ticket-status, nikad ne prima
   * `partially_ready` kao ulaz), ova funkcija MORA da tretira `partially_ready`
   * kao "još nije gotovo na toj stanici", inače bi se pogrešno svrstalo u
   * `queued` granu.
   */
  private deriveAggregateStatus(statuses: string[]): string {
    const active = statuses.filter((s) => s !== 'cancelled');
    if (active.length === 0) return 'cancelled';
    if (active.every((s) => s === 'completed')) return 'completed';
    if (active.some((s) => s === 'preparing' || s === 'partially_ready')) return 'preparing';
    if (active.every((s) => s === 'ready' || s === 'completed')) return 'ready';
    if (active.some((s) => s === 'ready')) return 'partially_ready';
    return 'queued';
  }

  /**
   * SLA pragovi za stanicu (FAZA 3 §39). Per-station override čita se iz
   * `kitchenStations.settings` (`slaWarningSeconds`/`slaCriticalSeconds`),
   * inače se koristi globalni default — vidi komentar uz
   * `DEFAULT_SLA_WARNING_SECONDS` iznad.
   */
  private getStationSlaThresholds(station: any): {
    warningSeconds: number;
    criticalSeconds: number;
  } {
    return getStationSlaThresholdsShared(station);
  }

  /** SLA clock (FAZA 3 §40): elapsed >= threshold uses ">=" so a ticket exactly at the threshold is already flagged. */
  private computeSlaState(
    elapsedSeconds: number,
    warningSeconds: number,
    criticalSeconds: number
  ): SlaState {
    if (elapsedSeconds >= criticalSeconds) return 'critical';
    if (elapsedSeconds >= warningSeconds) return 'warning';
    return 'ok';
  }

  /** Worst-of aggregate for a card that has multiple items with different SLA states. */
  private worstSlaState(states: SlaState[]): SlaState {
    if (states.includes('critical')) return 'critical';
    if (states.includes('warning')) return 'warning';
    return 'ok';
  }

  /** Lista stavki na stanici (za neposredni prikaz/izvoz), scoped na lokaciju. */
  async listItems(filters: {
    locationId: string;
    status?: string;
    kitchenStation?: string;
    orderId?: string;
    tenantId: string;
    limit?: number;
    offset?: number;
  }) {
    const predicates = [eq(schema.orders.locationId, filters.locationId)];
    predicates.push(eq(schema.orders.tenantId, filters.tenantId));
    if (filters.status) predicates.push(eq(schema.orderItems.status as any, filters.status));
    if (filters.kitchenStation)
      predicates.push(eq(schema.orderItems.kitchenStation as any, filters.kitchenStation));
    if (filters.orderId) predicates.push(eq(schema.orderItems.orderId, filters.orderId));

    const limit = Math.min(Math.max(Math.trunc(filters.limit ?? 200), 1), 1000);
    const offset = Math.max(Math.trunc(filters.offset ?? 0), 0);

    return this.db
      .select()
      .from(schema.orderItems)
      .innerJoin(schema.orders, eq(schema.orderItems.orderId, schema.orders.id))
      .where(and(...predicates))
      .orderBy(asc(schema.orderItems.sentAt), asc(schema.orderItems.createdAt))
      .limit(limit)
      .offset(offset);
  }

  // ---------------------------------------------------------------------------
  // Pomoćne metode
  // ---------------------------------------------------------------------------

  private async getOrderDetail(id: string, client: any) {
    const [order] = await client
      .select()
      .from(schema.orders)
      .where(eq(schema.orders.id, id))
      .limit(1);
    if (!order) throw new NotFoundException('Narudžba nije pronađena');

    const items = await client
      .select()
      .from(schema.orderItems)
      .where(eq(schema.orderItems.orderId, id))
      .orderBy(asc(schema.orderItems.displayOrder), asc(schema.orderItems.createdAt));
    return { ...order, items };
  }

  private async ensureOrder(id: string, client: any) {
    const [order] = await client
      .select()
      .from(schema.orders)
      .where(eq(schema.orders.id, id))
      .limit(1);
    if (!order) throw new NotFoundException('Narudžba nije pronađena');
    return order;
  }

  private async assertLocationBelongsToTenant(locationId: string, tenantId: string) {
    const location = await this.db.query.locations.findFirst({
      where: (fields: any, { and, eq }: any) =>
        and(eq(fields.id, locationId), eq(fields.tenantId, tenantId)),
    });
    if (!location) throw new BadRequestException('Lokacija ne pripada ovom tenantu');
  }

  private async bumpRevision(
    orderId: string,
    client: any,
    expectedRevision?: number
  ): Promise<void> {
    const set = {
      revision: sql`${schema.orders.revision} + 1`,
      updatedAt: new Date(),
    };
    if (expectedRevision === undefined) {
      await client.update(schema.orders).set(set).where(eq(schema.orders.id, orderId));
      return;
    }
    const updated = await client
      .update(schema.orders)
      .set(set)
      .where(and(eq(schema.orders.id, orderId), eq(schema.orders.revision, expectedRevision)))
      .returning({ id: schema.orders.id });
    if (!updated.length) {
      throw new ConflictException(
        'Narudžba je istovremeno izmenjena — osvežite podatke i pokušajte ponovo'
      );
    }
  }

  /**
   * Translates a kitchen item transition (board labels) into the order enum and records it.
   * A label with no order-enum reading is refused loudly rather than cast through: casting is
   * exactly how 'preparing' reached Postgres before. A transition that reads the same on both
   * sides at order level is not an order transition, so it writes no row.
   */
  private async recordItemTransition(
    client: any,
    orderId: string,
    fromLabel: string,
    toLabel: string,
    employeeId?: string,
    note?: string
  ): Promise<void> {
    const fromStatus = BOARD_TO_ORDER_STATUS[fromLabel];
    const toStatus = BOARD_TO_ORDER_STATUS[toLabel];
    if (!fromStatus || !toStatus) {
      throw new Error(`KDS status bez ekvivalenta u statusu narudžbe: ${fromLabel} → ${toLabel}`);
    }
    if (fromStatus === toStatus) return;
    await this.recordStatus(client, orderId, fromStatus, toStatus, employeeId, note);
  }

  private async recordStatus(
    client: any,
    orderId: string,
    fromStatus: OrderStatus | null,
    toStatus: OrderStatus,
    employeeId?: string,
    note?: string
  ): Promise<void> {
    await client.insert(schema.orderStatusHistory).values({
      id: crypto.randomUUID(),
      orderId,
      fromStatus,
      toStatus,
      employeeId,
      note,
      createdAt: new Date(),
    });
  }

  private assertNotStale(order: any, expectedRevision?: number): void {
    if (expectedRevision !== undefined && Number(order.revision) !== Number(expectedRevision)) {
      throw new ConflictException(
        'Narudžba je istovremeno izmenjena — osvežite podatke i pokušajte ponovo'
      );
    }
  }

  private elapsedSeconds(date: Date | string | null | undefined, now: number): number {
    if (!date) return 0;
    const t = new Date(date).getTime();
    if (Number.isNaN(t)) return 0;
    return Math.max(0, Math.floor((now - t) / 1000));
  }

  private isUniqueViolation(err: any): boolean {
    return hasPgErrorCode(err, PG_UNIQUE_VIOLATION);
  }
}
