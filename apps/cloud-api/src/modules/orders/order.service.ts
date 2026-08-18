import {
  Injectable,
  NotFoundException,
  BadRequestException,
  ConflictException,
} from '@nestjs/common';
import { Inject } from '@nestjs/common';
import * as schema from '../../database/schema';
import { eq, and, desc, asc, isNull, inArray, sql, count } from 'drizzle-orm';
import { calculateOrderItemTotals, sumTotals } from './order-pricing';

const PG_UNIQUE_VIOLATION = '23505';
const MAX_ORDER_NUMBER_RETRIES = 3;
const DEFAULT_PAGE_LIMIT = 100;
const MAX_PAGE_LIMIT = 500;

export interface AddOrderItemInput {
  /**
   * Optional client-generated durable id (Phase 2 offline slice 2 — Site Gateway's local-first
   * add-item, see docs/superpowers/specs/2026-08-18-offline-order-creation.md). When set,
   * `addItem` is idempotent on this id, mirroring `create`'s optional `id`: a retried call
   * (e.g. a redelivered `order.item_added.offline` sync event) is a no-op instead of a second
   * line item. When omitted, behaves exactly as before (cloud-direct add-item from pos-web).
   */
  id?: string;
  productId?: string;
  variantId?: string;
  productName: string;
  variantName?: string;
  quantity: number;
  unitPriceMinor: number;
  taxRateBps?: number;
  discountMinor?: number;
  kitchenStation?: string;
  note?: string;
  seatNumber?: number;
  course?: number;
  displayOrder?: number;
  modifiers?: Array<{
    modifierId?: string;
    groupId?: string;
    name: string;
    priceDeltaMinor?: number;
    quantity?: number;
  }>;
}

@Injectable()
export class OrderService {
  constructor(@Inject('DRIZZLE_DB') private db: any) {}

  /**
   * Kreiraj novu narudžbu, atomski unutar transakcije.
   *
   * Broj narudžbe se generiše kao MAX+1 za (lokacija, poslovni dan). Zbog
   * konkurentnih kasira ista kombinacija može da generiše isti broj; tada
   * jedinstveni indeks `orders_location_number_idx` odbije drugi insert i mi
   * transakciju ponavljamo sa svežim brojem (isprobamo najviše N puta).
   */
  async create(data: {
    /**
     * Optional client-generated durable id (Phase 2 offline slice — Site Gateway's
     * local-first order CREATE, see docs/superpowers/specs/2026-08-18-offline-order-creation.md).
     * When set, `create` is idempotent on this id: a retried call (e.g. a redelivered
     * `order.created.offline` sync event) returns the already-created order instead of
     * inserting a second one. When omitted, behaves exactly as before (cloud-direct
     * order creation from pos-web) with a server-generated random id.
     */
    id?: string;
    tenantId: string;
    locationId: string;
    tableId?: string;
    areaId?: string;
    employeeId?: string;
    type?: string;
    guestCount?: number;
    currency?: string;
    note?: string;
    businessDate?: string;
  }) {
    if (data.id) {
      const [existing] = await this.db.select().from(schema.orders).where(eq(schema.orders.id, data.id)).limit(1);
      if (existing) return existing;
    }

    for (let attempt = 0; attempt < MAX_ORDER_NUMBER_RETRIES; attempt++) {
      try {
        return await this.db.transaction(async (tx: any) => {
          // Reference integrity: lokacija mora da pripada tenantu, a sto lokaciji.
          await this.assertLocationBelongsToTenant(tx, data.locationId, data.tenantId);
          if (data.tableId) await this.assertTableBelongsToLocation(tx, data.tableId, data.locationId);

          const now = new Date();
          const orderNumber = await this.nextOrderNumber(tx, data.locationId, data.businessDate);

          const [order] = await tx
            .insert(schema.orders)
            .values({
              id: data.id ?? crypto.randomUUID(),
              tenantId: data.tenantId,
              locationId: data.locationId,
              tableId: data.tableId,
              areaId: data.areaId,
              employeeId: data.employeeId,
              orderNumber,
              type: (data.type ?? 'dine_in') as any,
              status: 'open',
              guestCount: data.guestCount ?? 1,
              currency: data.currency ?? 'RSD',
              subtotalMinor: 0,
              taxMinor: 0,
              discountMinor: 0,
              tipMinor: 0,
              totalMinor: 0,
              paidMinor: 0,
              note: data.note,
              openedAt: now,
              businessDate: data.businessDate ?? now.toISOString().slice(0, 10),
              revision: 1,
              createdAt: now,
              updatedAt: now,
            })
            .returning();

          await this.recordStatus(tx, order.id, null, 'open', data.employeeId);

          // Ako postoji sto, označi ga zauzetim.
          if (data.tableId) {
            await tx
              .update(schema.tables)
              .set({ status: 'occupied', updatedAt: now })
              .where(eq(schema.tables.id, data.tableId));
          }

          return order;
        });
      } catch (err) {
        if (attempt < MAX_ORDER_NUMBER_RETRIES - 1 && this.isUniqueViolation(err)) continue;
        throw err;
      }
    }
    throw new ConflictException('Nije moguće generisati jedinstven broj narudžbe');
  }

  /**
   * Listaj narudžbe po locationId / status / tableId / businessDate.
   * Podržava paginaciju (limit/offset) i opciono tenanta-scoping.
   */
  async list(filters: {
    locationId: string;
    status?: string;
    tableId?: string;
    businessDate?: string;
    tenantId?: string;
    limit?: number;
    offset?: number;
  }) {
    const predicates = [eq(schema.orders.locationId, filters.locationId)];
    if (filters.tenantId) predicates.push(eq(schema.orders.tenantId, filters.tenantId));
    if (filters.status) predicates.push(eq(schema.orders.status, filters.status as any));
    if (filters.tableId) predicates.push(eq(schema.orders.tableId, filters.tableId));
    if (filters.businessDate) predicates.push(eq(schema.orders.businessDate, filters.businessDate));

    const limit = this.clampLimit(filters.limit);
    const offset = Math.max(Math.trunc(filters.offset ?? 0), 0);

    return this.db
      .select()
      .from(schema.orders)
      .where(and(...predicates))
      .orderBy(desc(schema.orders.openedAt))
      .limit(limit)
      .offset(offset);
  }

  /** Ukupan broj narudžbi za iste filtere (za paginaciju). */
  async countOrders(filters: {
    locationId: string;
    status?: string;
    tableId?: string;
    businessDate?: string;
    tenantId?: string;
  }) {
    const predicates = [eq(schema.orders.locationId, filters.locationId)];
    if (filters.tenantId) predicates.push(eq(schema.orders.tenantId, filters.tenantId));
    if (filters.status) predicates.push(eq(schema.orders.status, filters.status as any));
    if (filters.tableId) predicates.push(eq(schema.orders.tableId, filters.tableId));
    if (filters.businessDate) predicates.push(eq(schema.orders.businessDate, filters.businessDate));

    const [row] = await this.db.select({ value: count() }).from(schema.orders).where(and(...predicates));
    return Number(row?.value ?? 0);
  }

  /**
   * Detalj narudžbe sa stavkama i modifikatorima.
   * Ako je dat `tenantId`, vraća narudžbu samo ako joj je vlasnik upravo taj
   * tenant (sprečava čitanje narudžbi drugog tenanta po pogađanom ID-u).
   */
  async findById(id: string, tenantId?: string) {
    return this.getOrderDetail(id, this.db, tenantId);
  }

  /**
   * Dodaj stavku (sa modifikatorima) u narudžbu i prebroj total.
   *
   * Multi-zapis (stavka + modifikatori + totali + revizija) je u transakciji.
   * `expectedRevision` omogućava optimističko zaključavanje: ako se narudžba
   * istovremeno menja u drugom toku, revizija se ne poklapa i dobijamo 409.
   */
  async addItem(orderId: string, input: AddOrderItemInput, employeeId?: string, expectedRevision?: number) {
    return this.db.transaction(async (tx: any) => {
      const order = await this.ensureOrder(orderId, tx);

      // Idempotency check runs before the order-status guard on purpose: a retried/redelivered
      // add-item for an item id that already landed must always be a clean no-op, even if the
      // order's status has since moved on (e.g. it was closed after this exact item was added
      // the first time) — see AddOrderItemInput.id's doc comment.
      if (input.id) {
        const [existingItem] = await tx
          .select()
          .from(schema.orderItems)
          .where(eq(schema.orderItems.id, input.id))
          .limit(1);
        if (existingItem) return this.getOrderDetail(orderId, tx);
      }

      if (order.status === 'closed' || order.status === 'voided' || order.status === 'cancelled') {
        throw new BadRequestException(`Narudžba je ${order.status} - nije moguće dodavati stavke`);
      }
      this.assertNotStale(order, expectedRevision);
      if (!Number.isInteger(input.quantity) || input.quantity <= 0) {
        throw new BadRequestException('Količina mora biti pozitivan ceo broj');
      }
      if (!Number.isInteger(input.unitPriceMinor) || input.unitPriceMinor < 0) {
        throw new BadRequestException('Jedinična cena mora biti nenegativan ceo broj');
      }
      if (input.discountMinor !== undefined && (input.discountMinor < 0 || input.discountMinor > input.unitPriceMinor * input.quantity)) {
        throw new BadRequestException('Popust ne može biti negativan niti veći od vrednosti stavke');
      }

      // Reference integrity: proizvod/varijanta moraju da pripadaju istom tenantu.
      await this.assertProductBelongsToTenant(tx, input.productId, order.tenantId);
      if (input.variantId) await this.assertVariantBelongsToProduct(tx, input.variantId, input.productId);

      const totals = calculateOrderItemTotals({
        quantity: input.quantity,
        unitPriceMinor: input.unitPriceMinor,
        taxRateBps: input.taxRateBps,
        discountMinor: input.discountMinor,
        modifiers: input.modifiers?.map(m => ({ priceDeltaMinor: m.priceDeltaMinor ?? 0, quantity: m.quantity ?? 1 })),
      });

      const now = new Date();
      const itemId = input.id ?? crypto.randomUUID();
      const maxDisplay = await this.maxDisplayOrder(orderId, tx);

      await tx.insert(schema.orderItems).values({
        id: itemId,
        orderId,
        productId: input.productId,
        variantId: input.variantId,
        productName: input.productName,
        variantName: input.variantName,
        quantity: input.quantity,
        unitPriceMinor: input.unitPriceMinor,
        taxRateBps: input.taxRateBps ?? 0,
        taxMinor: totals.taxMinor,
        discountMinor: totals.discountMinor,
        lineTotalMinor: totals.totalMinor,
        status: 'pending',
        kitchenStation: input.kitchenStation,
        note: input.note,
        seatNumber: input.seatNumber,
        course: input.course ?? 1,
        displayOrder: input.displayOrder ?? maxDisplay + 1,
        createdAt: now,
        updatedAt: now,
      });

      if (input.modifiers?.length) {
        await tx.insert(schema.orderItemModifiers).values(input.modifiers.map((modifier) => ({
          id: crypto.randomUUID(),
          orderItemId: itemId,
          modifierId: modifier.modifierId,
          groupId: modifier.groupId,
          name: modifier.name,
          priceDeltaMinor: modifier.priceDeltaMinor ?? 0,
          quantity: modifier.quantity ?? 1,
          createdAt: now,
        })));
      }

      await this.recalculateTotals(orderId, tx);
      await this.bumpRevision(orderId, tx, expectedRevision);
      return this.getOrderDetail(orderId, tx);
    });
  }

  /**
   * Pošalji stavke u kuhinju (status sent → in_progress na KDS-u).
   * Ako je `itemIds` undefined, šalje sve pending stavke. Ako je prazan niz,
   * ne radi ništa (klijent eksplicitno nije tražio slanje).
   *
   * Ovo je i "routing snapshot at dispatch time" tačka iz FAZA 3 §13/§15:
   * pored `order_items.status = 'sent'` (POS-facing vidljivost), za svaku
   * poslatu rundu se kreira po jedan `ProductionTicket` po stanici sa
   * `ProductionTicketItem` redovima čiji su prikazni podaci snapshot-ovani
   * u tom trenutku — kasnija promena kataloga/rutiranja ne menja već
   * poslati ticket (vidi docs/superpowers/specs/2026-08-18-production-ticket-model.md).
   */
  async sendItemsToKitchen(orderId: string, itemIds: string[] | undefined, employeeId?: string, expectedRevision?: number) {
    return this.db.transaction(async (tx: any) => {
      const order = await this.ensureOrder(orderId, tx);
      if (order.status === 'closed' || order.status === 'voided' || order.status === 'cancelled') {
        throw new BadRequestException(`Narudžba je ${order.status} - nije moguće slati u kuhinju`);
      }
      this.assertNotStale(order, expectedRevision);
      const now = new Date();

      // undefined → šalje sve pending; prazan niz → ništa.
      const targetIds = itemIds === undefined
        ? (await tx
            .select()
            .from(schema.orderItems)
            .where(and(eq(schema.orderItems.orderId, orderId), eq(schema.orderItems.status, 'pending'))))
          .map((i: any) => i.id)
        : itemIds;

      if (!targetIds.length) return this.getOrderDetail(orderId, tx);

      // Idempotency guard: only items that are still 'pending' right now actually transition
      // and get a production ticket. This makes a redelivery of the *same* explicit itemIds
      // safe (e.g. cloud-api's SyncService replaying `order.sent_to_kitchen.offline` after a
      // Gateway retry) — without this, re-running the loop below on already-'sent' items would
      // set the same status again (harmless) but createProductionTickets would insert a
      // *second* ticket for the same round (not harmless). Also correct for the ordinary
      // cloud-direct caller: retrying the same POST /send-to-kitchen twice no longer double-tickets.
      const currentRows: Array<{ id: string; status: string }> = await tx
        .select({ id: schema.orderItems.id, status: schema.orderItems.status })
        .from(schema.orderItems)
        .where(inArray(schema.orderItems.id, targetIds));
      const newlySentIds = currentRows.filter((row) => row.status === 'pending').map((row) => row.id);

      for (const id of targetIds) {
        await tx
          .update(schema.orderItems)
          .set({ status: 'sent', sentAt: now, updatedAt: now })
          .where(and(eq(schema.orderItems.id, id), eq(schema.orderItems.orderId, orderId)));
      }

      // Ako je narudžba bila draft/open, prebaci u sent (zabeleži pravi prelaz).
      const fromStatus = order.status;
      if (fromStatus === 'draft' || fromStatus === 'open') {
        await tx
          .update(schema.orders)
          .set({ status: 'sent', updatedAt: now })
          .where(eq(schema.orders.id, orderId));
        await this.recordStatus(tx, orderId, fromStatus, 'sent', employeeId);
      }

      if (newlySentIds.length) {
        await this.createProductionTickets(tx, { order, orderItemIds: newlySentIds, employeeId, now });
      }

      await this.bumpRevision(orderId, tx, expectedRevision);
      return this.getOrderDetail(orderId, tx);
    });
  }

  /**
   * Kreira ProductionTicket/ProductionTicketItem redove za jednu poslatu
   * rundu (FAZA 3 §16-18: jedan ticket = jedna runda za jednu stanicu).
   * Stavke bez `kitchenStation` (ili čiji kod ne odgovara nijednoj
   * konfigurisanoj stanici na lokaciji) se preskaču — "no route available"
   * (FAZA 3 §82) je van obima ovog slice-a; POS vidljivost stavke
   * (`order_items.status`) time nije pogođena.
   */
  private async createProductionTickets(
    tx: any,
    params: { order: any; orderItemIds: string[]; employeeId?: string; now: Date },
  ): Promise<void> {
    const { order, orderItemIds, employeeId, now } = params;

    const items = await tx
      .select()
      .from(schema.orderItems)
      .where(inArray(schema.orderItems.id, orderItemIds));
    const routableItems = items.filter((i: any) => !!i.kitchenStation);
    if (!routableItems.length) return;

    const modifierRows = await tx
      .select()
      .from(schema.orderItemModifiers)
      .where(inArray(schema.orderItemModifiers.orderItemId, orderItemIds));
    const modifiersByItem = new Map<string, any[]>();
    for (const m of modifierRows) {
      const list = modifiersByItem.get(m.orderItemId) ?? [];
      list.push({ name: m.name, priceDeltaMinor: m.priceDeltaMinor, quantity: m.quantity });
      modifiersByItem.set(m.orderItemId, list);
    }

    let tableDisplayName: string | null = null;
    if (order.tableId) {
      const [tableRow] = await tx.select().from(schema.tables).where(eq(schema.tables.id, order.tableId)).limit(1);
      if (tableRow) tableDisplayName = tableRow.name ?? `Sto ${tableRow.number}`;
    }

    const byStation = new Map<string, any[]>();
    for (const item of routableItems) {
      const list = byStation.get(item.kitchenStation as string) ?? [];
      list.push(item);
      byStation.set(item.kitchenStation as string, list);
    }

    const sourceRoundId = crypto.randomUUID();

    for (const [stationCode, stationItems] of byStation) {
      const [station] = await tx
        .select()
        .from(schema.kitchenStations)
        .where(and(eq(schema.kitchenStations.code, stationCode), eq(schema.kitchenStations.locationId, order.locationId)))
        .limit(1);
      if (!station) continue; // nema konfigurisane rute → van obima ovog slice-a

      const ticketId = crypto.randomUUID();
      await tx.insert(schema.productionTickets).values({
        id: ticketId,
        tenantId: order.tenantId,
        locationId: order.locationId,
        stationId: station.id,
        sourceOrderId: order.id,
        sourceOrderNumber: order.orderNumber,
        sourceRoundId,
        orderTypeSnapshot: order.type,
        tableId: order.tableId ?? null,
        tableDisplayNameSnapshot: tableDisplayName,
        operatorId: employeeId ?? null,
        status: 'queued',
        sentAt: now,
        version: 1,
        createdAt: now,
        updatedAt: now,
      });

      await tx.insert(schema.productionTicketItems).values(
        stationItems.map((item: any) => ({
          id: crypto.randomUUID(),
          productionTicketId: ticketId,
          sourceOrderItemId: item.id,
          catalogItemId: item.productId ?? null,
          nameSnapshot: item.productName,
          variantNameSnapshot: item.variantName ?? null,
          quantitySnapshot: item.quantity,
          modifierSnapshot: modifiersByItem.get(item.id) ?? [],
          noteSnapshot: item.note ?? null,
          seatNumberSnapshot: item.seatNumber ?? null,
          courseSnapshot: item.course ?? 1,
          displayOrderSnapshot: item.displayOrder ?? 0,
          status: 'queued',
          queuedAt: now,
          version: 1,
          createdAt: now,
          updatedAt: now,
        })),
      );
    }
  }

  /**
   * Dozvoljeni prelasci statusa narudžbe.
   */
  private static readonly ALLOWED_TRANSITIONS: Record<string, Set<string>> = {
    draft: new Set(['open', 'sent', 'cancelled', 'voided']),
    open: new Set(['sent', 'cancelled', 'voided']),
    sent: new Set(['in_progress', 'ready', 'served', 'closed', 'cancelled', 'voided']),
    in_progress: new Set(['ready', 'served', 'closed', 'cancelled', 'voided']),
    ready: new Set(['served', 'closed', 'cancelled', 'voided']),
    served: new Set(['closed', 'cancelled', 'voided']),
    closed: new Set(['voided']),
    voided: new Set(),
    cancelled: new Set(),
  };

  private static readonly VALID_ORDER_STATUSES = new Set([
    'draft', 'open', 'sent', 'in_progress', 'ready', 'served', 'closed', 'voided', 'cancelled',
  ]);

  /**
   * Promeni status narudžbe (atomski, sa optimističkim zaključavanjem).
   */
  async changeStatus(orderId: string, toStatus: string, employeeId?: string, note?: string, expectedRevision?: number) {
    if (!OrderService.VALID_ORDER_STATUSES.has(toStatus)) {
      throw new BadRequestException(`Nepoznat status narudžbe: ${toStatus}`);
    }
    return this.db.transaction(async (tx: any) => {
      const order = await this.ensureOrder(orderId, tx);
      const fromStatus = order.status as string;
      if (fromStatus === toStatus) return this.getOrderDetail(orderId, tx);

      const allowed = OrderService.ALLOWED_TRANSITIONS[fromStatus];
      if (!allowed || !allowed.has(toStatus)) {
        throw new BadRequestException(`Nedozvoljen prelazak ${fromStatus} → ${toStatus}`);
      }
      this.assertNotStale(order, expectedRevision);
      const now = new Date();

      const set: Record<string, unknown> = { status: toStatus as any, updatedAt: now };
      if (toStatus === 'closed') set.closedAt = now;

      await tx
        .update(schema.orders)
        .set(set)
        .where(eq(schema.orders.id, orderId));

      await this.recordStatus(tx, orderId, fromStatus as any, toStatus as any, employeeId, note);

      // Oslobodi sto ako se zatvara/poništava.
      if (['closed', 'voided', 'cancelled'].includes(toStatus) && order.tableId) {
        await tx
          .update(schema.tables)
          .set({ status: 'available', updatedAt: now })
          .where(eq(schema.tables.id, order.tableId));
      }

      await this.bumpRevision(orderId, tx, expectedRevision);
      return this.getOrderDetail(orderId, tx);
    });
  }

  /**
   * Poništi (void) pojedinačnu stavku.
   */
  async voidItem(orderId: string, itemId: string, reason?: string, employeeId?: string, expectedRevision?: number) {
    return this.db.transaction(async (tx: any) => {
      const order = await this.ensureOrder(orderId, tx);
      if (order.status === 'closed' || order.status === 'voided' || order.status === 'cancelled') {
        throw new BadRequestException(`Narudžba je ${order.status} - nije moguće poništavati stavke`);
      }
      this.assertNotStale(order, expectedRevision);
      const now = new Date();
      const [item] = await tx
        .update(schema.orderItems)
        .set({ status: 'voided', voidedAt: now, voidReason: reason, updatedAt: now })
        .where(and(eq(schema.orderItems.id, itemId), eq(schema.orderItems.orderId, orderId)))
        .returning();

      if (!item) throw new NotFoundException('Stavka nije pronađena');
      // Zabeleži ko je poništio stavku kroz postojeći history slog narudžbe.
      await this.recordStatus(
        tx,
        orderId,
        order.status as string,
        order.status as string,
        employeeId,
        `Poništena stavka ${item.id}${reason ? `: ${reason}` : ''}`,
      );
      await this.recalculateTotals(orderId, tx);
      await this.bumpRevision(orderId, tx, expectedRevision);
      return this.getOrderDetail(orderId, tx);
    });
  }

  /**
   * Otkaži (cancel) narudžbu.
   */
  async cancelOrder(orderId: string, employeeId?: string, reason?: string, expectedRevision?: number) {
    return this.changeStatus(orderId, 'cancelled', employeeId, reason, expectedRevision);
  }

  /**
   * Zatvori narudžbu.
   */
  async closeOrder(orderId: string, employeeId?: string, expectedRevision?: number) {
    return this.changeStatus(orderId, 'closed', employeeId, undefined, expectedRevision);
  }

  /**
   * Ažuriraj napojnicu.
   */
  async setTip(orderId: string, tipMinor: number, expectedRevision?: number) {
    if (!Number.isInteger(tipMinor) || tipMinor < 0) {
      throw new BadRequestException('Napojnica mora biti nenegativan ceo iznos');
    }
    return this.db.transaction(async (tx: any) => {
      const order = await this.ensureOrder(orderId, tx);
      if (order.status === 'closed' || order.status === 'voided' || order.status === 'cancelled') {
        throw new BadRequestException(`Narudžba je ${order.status} - nije moguće menjati napojnicu`);
      }
      this.assertNotStale(order, expectedRevision);
      const now = new Date();
      await tx
        .update(schema.orders)
        .set({ tipMinor, updatedAt: now })
        .where(eq(schema.orders.id, orderId));
      await this.recalculateTotals(orderId, tx);
      await this.bumpRevision(orderId, tx, expectedRevision);
      return this.getOrderDetail(orderId, tx);
    });
  }

  /**
   * Osveži paidMinor (koristi payments modul).
   */
  async setPaid(orderId: string, paidMinor: number, employeeId?: string, expectedRevision?: number) {
    if (!Number.isInteger(paidMinor) || paidMinor < 0) {
      throw new BadRequestException('Iznos plaćanja mora biti nenegativan ceo broj');
    }
    return this.db.transaction(async (tx: any) => {
      const order = await this.ensureOrder(orderId, tx);
      if (order.status === 'closed' || order.status === 'voided' || order.status === 'cancelled') {
        throw new BadRequestException(`Narudžba je ${order.status} - nije moguće evidentirati plaćanje`);
      }
      this.assertNotStale(order, expectedRevision);
      const now = new Date();
      const totalPaid = order.paidMinor + paidMinor;
      const fullyPaid = totalPaid >= order.totalMinor;
      const set: Record<string, unknown> = { paidMinor: totalPaid, updatedAt: now };
      if (fullyPaid && order.status !== 'closed') {
        set.status = 'closed';
        set.closedAt = now;
        await this.recordStatus(tx, orderId, order.status as any, 'closed');
        if (order.tableId) {
          await tx.update(schema.tables).set({ status: 'available', updatedAt: now }).where(eq(schema.tables.id, order.tableId));
        }
      }
      await tx.update(schema.orders).set(set).where(eq(schema.orders.id, orderId));
      await this.bumpRevision(orderId, tx, expectedRevision);
      return this.getOrderDetail(orderId, tx);
    });
  }

  // -----------------------------------------------------------------------
  // Pomoćne metode
  // -----------------------------------------------------------------------

  private async getOrderDetail(id: string, client: any, tenantId?: string) {
    const predicates = [eq(schema.orders.id, id)];
    if (tenantId) predicates.push(eq(schema.orders.tenantId, tenantId));
    const [order] = await client
      .select()
      .from(schema.orders)
      .where(and(...predicates))
      .limit(1);

    if (!order) throw new NotFoundException('Narudžba nije pronađena');

    const items = await client
      .select()
      .from(schema.orderItems)
      .where(eq(schema.orderItems.orderId, id))
      .orderBy(asc(schema.orderItems.displayOrder), asc(schema.orderItems.createdAt));

    const itemIds = items.map((i: any) => i.id);
    let modifiers: any[] = [];
    if (itemIds.length) {
      modifiers = await client
        .select()
        .from(schema.orderItemModifiers)
        .where(inArray(schema.orderItemModifiers.orderItemId, itemIds));
    }

    const itemsWithModifiers = items.map((item: any) => ({
      ...item,
      modifiers: modifiers.filter((m: any) => m.orderItemId === item.id),
    }));

    return { ...order, items: itemsWithModifiers };
  }

  private async ensureOrder(id: string, client: any = this.db) {
    const [order] = await client.select().from(schema.orders).where(eq(schema.orders.id, id)).limit(1);
    if (!order) throw new NotFoundException('Narudžba nije pronađena');
    return order;
  }

  private async nextOrderNumber(client: any, locationId: string, businessDate?: string): Promise<number> {
    const date = businessDate ?? new Date().toISOString().slice(0, 10);
    const rows = await client
      .select({ max: sql<number>`COALESCE(MAX(${schema.orders.orderNumber}), 0)` })
      .from(schema.orders)
      .where(and(eq(schema.orders.locationId, locationId), eq(schema.orders.businessDate, date)));
    return (rows[0]?.max ?? 0) + 1;
  }

  private async maxDisplayOrder(orderId: string, client: any = this.db): Promise<number> {
    const rows = await client
      .select({ max: sql<number>`COALESCE(MAX(${schema.orderItems.displayOrder}), 0)` })
      .from(schema.orderItems)
      .where(eq(schema.orderItems.orderId, orderId));
    return rows[0]?.max ?? 0;
  }

  private async recalculateTotals(orderId: string, client: any = this.db): Promise<void> {
    const items = await client
      .select()
      .from(schema.orderItems)
      .where(and(eq(schema.orderItems.orderId, orderId), isNull(schema.orderItems.voidedAt)));

    const itemTotals = items
      .filter((i: any) => i.status !== 'voided' && i.status !== 'cancelled')
      .map((i: any) => ({
        // Subtotal pre popusta i poreza: lineTotalMinor = (subtotal - popust) + porez
        subtotalMinor: i.lineTotalMinor - i.taxMinor + i.discountMinor,
        taxMinor: i.taxMinor,
        discountMinor: i.discountMinor,
        totalMinor: i.lineTotalMinor,
      }));

    const [order] = await client.select().from(schema.orders).where(eq(schema.orders.id, orderId)).limit(1);
    const totals = sumTotals(itemTotals, order?.tipMinor ?? 0);

    await client
      .update(schema.orders)
      .set({
        subtotalMinor: totals.subtotalMinor,
        taxMinor: totals.taxMinor,
        discountMinor: totals.discountMinor,
        totalMinor: totals.totalMinor,
        tipMinor: totals.tipMinor,
        updatedAt: new Date(),
      })
      .where(eq(schema.orders.id, orderId));
  }

  /**
   * Uveća reviziju narudžbe. Ako je dat `expectedRevision`, uvećanje je
   * uslovljeno (compare-and-swap): WHERE id = ? AND revision = expectedRevision.
   * Ako se nijedan red ne poklopi, neko je istovremeno menjao narudžbu →
   * 409 Conflict (transakcija se povlači).
   */
  private async bumpRevision(orderId: string, client: any = this.db, expectedRevision?: number): Promise<void> {
    if (expectedRevision === undefined) {
      await client
        .update(schema.orders)
        .set({ revision: sql`${schema.orders.revision} + 1` })
        .where(eq(schema.orders.id, orderId));
      return;
    }

    const updated = await client
      .update(schema.orders)
      .set({ revision: sql`${schema.orders.revision} + 1` })
      .where(and(eq(schema.orders.id, orderId), eq(schema.orders.revision, expectedRevision)))
      .returning({ id: schema.orders.id });

    if (!updated.length) {
      throw new ConflictException('Narudžba je istovremeno izmenjena — osvežite podatke i pokušajte ponovo');
    }
  }

  private assertNotStale(order: any, expectedRevision?: number): void {
    if (expectedRevision !== undefined && Number(order.revision) !== Number(expectedRevision)) {
      throw new ConflictException('Narudžba je istovremeno izmenjena — osvežite podatke i pokušajte ponovo');
    }
  }

  private async recordStatus(
    client: any,
    orderId: string,
    fromStatus: string | null,
    toStatus: string,
    employeeId?: string,
    note?: string,
  ): Promise<void> {
    await client.insert(schema.orderStatusHistory).values({
      id: crypto.randomUUID(),
      orderId,
      fromStatus: fromStatus as any,
      toStatus: toStatus as any,
      employeeId,
      note,
      createdAt: new Date(),
    });
  }

  // -----------------------------------------------------------------------
  // Reference integrity
  // -----------------------------------------------------------------------

  private async assertProductBelongsToTenant(client: any, productId: string | undefined, tenantId: string) {
    if (!productId) return;
    const product = await client.query.products.findFirst({
      where: (fields: any, { and, eq }: any) => and(eq(fields.id, productId), eq(fields.tenantId, tenantId)),
    });
    if (!product) throw new BadRequestException('Proizvod ne pripada ovom tenantu');
  }

  private async assertVariantBelongsToProduct(client: any, variantId: string, productId?: string) {
    const variant = await client.query.productVariants.findFirst({
      where: (fields: any, { eq }: any) => eq(fields.id, variantId),
    });
    if (!variant) throw new BadRequestException('Varijanta nije pronađena');
    if (productId && variant.productId !== productId) {
      throw new BadRequestException('Varijanta ne pripada ovom proizvodu');
    }
  }

  private async assertLocationBelongsToTenant(client: any, locationId: string, tenantId: string) {
    const location = await client.query.locations.findFirst({
      where: (fields: any, { and, eq }: any) => and(eq(fields.id, locationId), eq(fields.tenantId, tenantId)),
    });
    if (!location) throw new BadRequestException('Lokacija ne pripada ovom tenantu');
  }

  private async assertTableBelongsToLocation(client: any, tableId: string, locationId: string) {
    const table = await client.query.tables.findFirst({
      where: (fields: any, { eq }: any) => eq(fields.id, tableId),
      with: { area: true },
    });
    if (!table) throw new BadRequestException('Sto nije pronađen');
    if (table.area?.locationId !== locationId) {
      throw new BadRequestException('Sto ne pripada ovoj lokaciji');
    }
  }

  // -----------------------------------------------------------------------
  // Pomagala
  // -----------------------------------------------------------------------

  private isUniqueViolation(err: any): boolean {
    return !!err && typeof err === 'object' && err.code === PG_UNIQUE_VIOLATION;
  }

  private clampLimit(limit?: number): number {
    if (limit === undefined) return DEFAULT_PAGE_LIMIT;
    return Math.min(Math.max(Math.trunc(limit), 1), MAX_PAGE_LIMIT);
  }
}
