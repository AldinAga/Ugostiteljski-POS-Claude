import {
  Injectable,
  NotFoundException,
  BadRequestException,
  ConflictException,
  ForbiddenException,
} from '@nestjs/common';
import { licenceRefusal } from '../licence/licence-refusal';
import type { RequestLicence } from '../licence/licence-state.service';
import { Inject, Optional } from '@nestjs/common';
import * as schema from '../../database/schema';
import { eq, and, desc, asc, isNull, inArray, sql, count } from 'drizzle-orm';
import { hasPgErrorCode } from '../../common/errors';
import { calculateOrderItemTotals, sumTotals } from './order-pricing';
import { assertLineStaysCovered, itemAllocatedMinor, loadItemBalances } from './item-balances';
import { closeOrderIfFullyPaid, orderIsOpen, releaseTableIfNoOpenBill } from './close-order';
import { GUEST_ORDER_ADOPTED_MESSAGE } from './order-adoption.constants';

/** The order's own location's time zone, for "same business day" comparisons in SQL. */
const LOCATION_TZ = sql`(SELECT l.timezone FROM locations l WHERE l.id = ${schema.orders.locationId})`;
import { localBusinessDate } from './business-date';
import { InventoryService } from '../inventory/inventory.service';
import { KdsEventsService } from '../kds/kds-events.service';
import { deriveTicketStatus } from '../kds/production-ticket-status.util';

/**
 * An item change refused because the order is no longer open (closed, voided, cancelled).
 * Still a 400 over HTTP; a distinct class so the sync path can tell "this can never apply"
 * (acknowledge as rejected) from "not there yet" (NotFound, retry).
 */
export class OrderNotOpenError extends BadRequestException {}

/**
 * voidItem found the order (tenant-scoped) but no such item on it. Still a 404 over HTTP; a
 * distinct class so the sync path can tell "the item will never arrive" (its add was refused on
 * the cloud and dead-lettered on the gateway, review D2) from "the ORDER is not here yet", which
 * is a plain NotFoundException from ensureOrder and stays a retry.
 */
export class OrderItemNotFoundError extends NotFoundException {
  constructor() {
    super('Stavka nije pronađena');
  }
}

/**
 * voidItem refused a line that has a captured payment allocation (split by items). 409 with a
 * stable `code` over HTTP; a distinct class so the sync path can tell "no retry can ever apply
 * this" (the payment must be voided first) from a transient failure.
 */
export class ItemHasPaymentError extends ConflictException {
  constructor() {
    super({
      code: 'ItemHasPayment',
      message: 'Stavka je plaćena (delimično ili u celosti) — prvo poništite uplatu te stavke',
    });
  }
}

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

/**
 * Where `addItem` takes an item's money from. REQUIRED on every call, deliberately: before this
 * existed, addItem stored whatever `unitPriceMinor` / modifier `priceDeltaMinor` the client sent,
 * and the public QR guest menu is one of those clients — a guest could order a pizza for 1 para
 * by editing the request. An optional flag would let the next caller silently reopen that.
 *
 * - `'catalog'` — unit price (base + variant delta), product/variant name and every modifier's
 *   price, name and group are read from the database; the client's numbers are ignored. Every
 *   client-facing path uses it: pos-web and the QR guest menu (OrderController) and Site Gateway
 *   offline sync (SyncService).
 * - `'caller'` — stored as sent. Only for trusted server-side integrations whose price is
 *   authoritative: a Wolt/Glovo order was already paid at the platform's price (DeliveryService).
 *
 * `'catalog'` also decides the other two money fields a client could otherwise set:
 * - `discountMinor` is accepted only when `discountAllowed` — the caller holds `orders.discount`
 *   (resolved by OrderController from the AUTHENTICATED employee, never the body). A QR guest
 *   does not hold it, so it can no longer send "discount = full price".
 * - `taxRateBps` from the client is ignored (stored as 0). No client sends one today, so this
 *   keeps every real order's tax exactly as it is while closing "send tax 0".
 */
export type AddItemPriceSource = 'catalog' | 'caller';

export type AddItemPricing =
  { priceSource: 'catalog'; discountAllowed: boolean } | { priceSource: 'caller' };

@Injectable()
export class OrderService {
  constructor(
    @Inject('DRIZZLE_DB') private db: any,
    // Optional/default so existing `new OrderService(db)` unit tests keep
    // working unchanged (mirrors the same pattern in KdsService); Nest DI
    // always supplies the real singleton shared with KdsGateway via
    // OrdersModule importing KdsModule (see orders.module.ts).
    private readonly kdsEvents: KdsEventsService = new KdsEventsService(),
    // Optional for the same reason; used only when an item void/quantity drop
    // makes the order fully paid and closes it (stock consumed at close).
    @Optional() private readonly inventory?: InventoryService
  ) {}

  /**
   * Kreiraj novu narudžbu, atomski unutar transakcije.
   *
   * Broj narudžbe se generiše kao MAX+1 za (lokacija, poslovni dan). Zbog
   * konkurentnih kasira ista kombinacija može da generiše isti broj; tada
   * jedinstveni indeks `orders_location_number_idx` odbije drugi insert i mi
   * transakciju ponavljamo sa svežim brojem (isprobamo najviše N puta).
   */
  async create(
    data: {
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
      /** Set only by DeliveryService for a Wolt/Glovo-originated order (see
       *  schema/index.ts's comment on orders.externalPlatform). Both or neither. */
      externalPlatform?: string;
      externalRef?: string;
      /** Set only by SyncService for a till's synced table bill: staff-managed from creation. */
      adoptedByDeviceId?: string;
    },
    guest?: { guestTableId: string }
  ) {
    if (data.id) {
      const [existing] = await this.db
        .select()
        .from(schema.orders)
        .where(eq(schema.orders.id, data.id))
        .limit(1);
      if (existing) {
        // The id is client-supplied, so it can collide with another tenant's/location's row.
        // Only the same tenant+location may get the idempotent replay; anything else is a
        // conflict and must not echo the foreign row back (same rule as capturePayment).
        if (existing.tenantId !== data.tenantId || existing.locationId !== data.locationId) {
          throw new ConflictException('Narudžba sa ovim ID-jem već postoji');
        }
        return existing;
      }
    }

    for (let attempt = 0; attempt < MAX_ORDER_NUMBER_RETRIES; attempt++) {
      try {
        return await this.db.transaction(async (tx: any) => {
          // Reference integrity: lokacija mora da pripada tenantu, a sto lokaciji.
          await this.assertLocationBelongsToTenant(tx, data.locationId, data.tenantId);
          if (data.employeeId) {
            // employeeId comes from the body / sync payload: verify the owner before writing it.
            const [emp] = await tx
              .select({ id: schema.employees.id })
              .from(schema.employees)
              .where(
                and(
                  eq(schema.employees.id, data.employeeId),
                  eq(schema.employees.tenantId, data.tenantId)
                )
              )
              .limit(1);
            if (!emp) throw new BadRequestException('Zaposleni ne pripada ovom tenantu');
          }
          if (data.tableId)
            await this.assertTableBelongsToLocation(tx, data.tableId, data.locationId);
          if (guest) {
            // One open guest bill per table (review N2a): a second submit -- from the same phone
            // or another guest at the table -- continues the open bill instead of starting a
            // second one the till would never see.
            const open = await this.guestTableBill(tx, data.tenantId, guest, data.tableId);
            if (open) return open;
          }

          const now = new Date();
          // The restaurant's day (location timezone), not UTC's: an order at 00:30 local belongs to
          // the new day. The number counter and the column must use the same value.
          const businessDate =
            data.businessDate ?? (await this.locationBusinessDate(tx, data.locationId, now));
          const orderNumber = await this.nextOrderNumber(tx, data.locationId, businessDate);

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
              externalPlatform: data.externalPlatform,
              externalRef: data.externalRef,
              ...(data.adoptedByDeviceId
                ? { adoptedByDeviceId: data.adoptedByDeviceId, adoptedAt: now }
                : {}),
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
              businessDate,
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
    tenantId: string;
    limit?: number;
    offset?: number;
  }) {
    const predicates = [eq(schema.orders.locationId, filters.locationId)];
    predicates.push(eq(schema.orders.tenantId, filters.tenantId));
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
    tenantId: string;
  }) {
    const predicates = [eq(schema.orders.locationId, filters.locationId)];
    predicates.push(eq(schema.orders.tenantId, filters.tenantId));
    if (filters.status) predicates.push(eq(schema.orders.status, filters.status as any));
    if (filters.tableId) predicates.push(eq(schema.orders.tableId, filters.tableId));
    if (filters.businessDate) predicates.push(eq(schema.orders.businessDate, filters.businessDate));

    const [row] = await this.db
      .select({ value: count() })
      .from(schema.orders)
      .where(and(...predicates));
    return Number(row?.value ?? 0);
  }

  /**
   * Detalj narudžbe sa stavkama i modifikatorima.
   * Ako je dat `tenantId`, vraća narudžbu samo ako joj je vlasnik upravo taj
   * tenant (sprečava čitanje narudžbi drugog tenanta po pogađanom ID-u).
   */
  async findById(id: string, tenantId: string) {
    return this.getOrderDetail(id, this.db, tenantId);
  }

  /**
   * Dodaj stavku (sa modifikatorima) u narudžbu i prebroj total.
   *
   * Multi-zapis (stavka + modifikatori + totali + revizija) je u transakciji.
   * `expectedRevision` omogućava optimističko zaključavanje: ako se narudžba
   * istovremeno menja u drugom toku, revizija se ne poklapa i dobijamo 409.
   */
  async addItem(
    orderId: string,
    input: AddOrderItemInput,
    opts: {
      tenantId: string;
      employeeId?: string;
      expectedRevision?: number;
      /** The caller is a QR guest session: its token's table (OrderController reads the claim). */
      guestTableId?: string;
    } & AddItemPricing
  ) {
    const { tenantId, employeeId: _employeeId, expectedRevision, priceSource } = opts;
    return this.db.transaction(async (tx: any) => {
      const order = await this.ensureOrder(orderId, tx, tenantId);
      this.assertGuestOwnsOrder(order, opts.guestTableId);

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
        if (existingItem) {
          // The order above is tenant-verified; an item id that lives under a different order
          // is someone else's row, not a replay of this add.
          if (existingItem.orderId !== orderId) {
            throw new ConflictException('Stavka sa ovim ID-jem već postoji');
          }
          return this.getOrderDetail(orderId, tx, tenantId);
        }
      }

      // Claim the order row before anything else is written. A status check on the
      // read above is not enough: a payment can close the order between that read and
      // our totals UPDATE, which would then land on the closed row (closed with
      // total > paid, the new item's stock never consumed). The claim takes the row
      // lock for this transaction, so a concurrent payment either commits first (we
      // see 'closed' and refuse) or waits for us (and sees the new total).
      const [claimed] = await tx
        .update(schema.orders)
        .set({ updatedAt: new Date() })
        .where(
          and(eq(schema.orders.id, orderId), eq(schema.orders.tenantId, tenantId), orderIsOpen())
        )
        .returning();
      if (!claimed) {
        const [current] = await tx
          .select()
          .from(schema.orders)
          .where(and(eq(schema.orders.id, orderId), eq(schema.orders.tenantId, tenantId)))
          .limit(1);
        const status = current?.status ?? order.status;
        // A closed order is a paid bill (split payments close it exactly when the last
        // share lands). Adding to it would reopen a debt nobody will collect, so it is
        // a state conflict (409), matching the Site Gateway's answer for the same case.
        if (status === 'closed') throw new ConflictException('Račun je plaćen');
        throw new BadRequestException(`Narudžba je ${status} - nije moguće dodavati stavke`);
      }
      // A till has taken this order over (OrderAdoptionService): its gateway copy is the bill
      // now, and an item the guest added here would never be charged. Checked on the claimed
      // row, so a concurrent adoption either committed first (refused here) or waits for this
      // add (and mirrors the item).
      if (opts.guestTableId && claimed.adoptedByDeviceId) {
        throw new ConflictException(GUEST_ORDER_ADOPTED_MESSAGE);
      }
      this.assertNotStale(claimed, expectedRevision);
      if (!Number.isInteger(input.quantity) || input.quantity <= 0) {
        throw new BadRequestException('Količina mora biti pozitivan ceo broj');
      }
      // A note is free text from any client — the cloud-direct request body as much as an
      // offline sync event's JSON payload — and neither is bounded upstream. For 'catalog'
      // callers (POS/QR/sync) an oversized note is rejected outright. 'caller' is different:
      // it is DeliveryService's Wolt/Glovo integration, whose note is the PLATFORM's customer
      // note — already accepted by the platform, arrives after the order exists there, and is
      // not something the guest or the restaurant can shorten. Failing the whole item add would
      // mean a paid delivery order cannot be created at all over a note length; truncating (not
      // rejecting) is the only option that keeps the order flowing.
      const noteTooLong =
        input.note !== undefined && input.note !== null && input.note.length > 200;
      if (noteTooLong && priceSource === 'catalog') {
        throw new BadRequestException('Napomena može imati najviše 200 znakova');
      }
      const effectiveNote =
        noteTooLong && priceSource === 'caller' ? input.note!.slice(0, 200) : input.note;

      // Reference integrity: proizvod/varijanta moraju da pripadaju istom tenantu.
      const product = await this.assertProductBelongsToTenant(tx, input.productId, order.tenantId);
      const variant = input.variantId
        ? await this.assertVariantBelongsToProduct(tx, input.variantId, input.productId)
        : undefined;

      // Resolved AFTER the order-status guard above, so a closed order still answers "closed"
      // rather than a pricing error, and BEFORE the price/discount checks below, so those run
      // against the price that will actually be stored.
      const priced =
        priceSource === 'catalog'
          ? await this.priceFromCatalog(tx, input, product, variant)
          : {
              unitPriceMinor: input.unitPriceMinor,
              productName: input.productName,
              variantName: input.variantName,
              modifiers: input.modifiers,
            };

      if (!Number.isInteger(priced.unitPriceMinor) || priced.unitPriceMinor < 0) {
        throw new BadRequestException('Jedinična cena mora biti nenegativan ceo broj');
      }
      if (
        opts.priceSource === 'catalog' &&
        input.discountMinor !== undefined &&
        input.discountMinor !== 0 &&
        !opts.discountAllowed
      ) {
        throw new ForbiddenException('Popust na stavci zahteva dozvolu orders.discount');
      }
      if (
        input.discountMinor !== undefined &&
        (input.discountMinor < 0 || input.discountMinor > priced.unitPriceMinor * input.quantity)
      ) {
        throw new BadRequestException(
          'Popust ne može biti negativan niti veći od vrednosti stavke'
        );
      }
      // See AddItemPriceSource: a client-supplied tax rate is not a catalog fact.
      const taxRateBps = priceSource === 'catalog' ? 0 : input.taxRateBps;

      const totals = calculateOrderItemTotals({
        quantity: input.quantity,
        unitPriceMinor: priced.unitPriceMinor,
        taxRateBps,
        discountMinor: input.discountMinor,
        modifiers: priced.modifiers?.map((m) => ({
          priceDeltaMinor: m.priceDeltaMinor ?? 0,
          quantity: m.quantity ?? 1,
        })),
      });

      const now = new Date();
      const itemId = input.id ?? crypto.randomUUID();
      const maxDisplay = await this.maxDisplayOrder(orderId, tx);

      await tx.insert(schema.orderItems).values({
        id: itemId,
        orderId,
        productId: input.productId,
        variantId: input.variantId,
        productName: priced.productName,
        variantName: priced.variantName,
        quantity: input.quantity,
        unitPriceMinor: priced.unitPriceMinor,
        taxRateBps: taxRateBps ?? 0,
        taxMinor: totals.taxMinor,
        discountMinor: totals.discountMinor,
        lineTotalMinor: totals.totalMinor,
        status: 'pending',
        // No client (pos-web, guest-web) actually sends kitchenStation on add-item -- every
        // caller relies on the catalog's own default routing. Falling back to the product's
        // own `kitchenStation` here (rather than requiring the client to echo it back) is what
        // makes createProductionTickets' routableItems filter ever see a non-null value for a
        // real order; an explicit client-supplied value (if one is ever sent) still wins.
        kitchenStation: input.kitchenStation ?? product?.kitchenStation ?? null,
        note: effectiveNote,
        seatNumber: input.seatNumber,
        course: input.course ?? 1,
        displayOrder: input.displayOrder ?? maxDisplay + 1,
        createdAt: now,
        updatedAt: now,
      });

      if (priced.modifiers?.length) {
        await tx.insert(schema.orderItemModifiers).values(
          priced.modifiers.map((modifier) => ({
            id: crypto.randomUUID(),
            orderItemId: itemId,
            modifierId: modifier.modifierId,
            groupId: modifier.groupId,
            name: modifier.name,
            priceDeltaMinor: modifier.priceDeltaMinor ?? 0,
            quantity: modifier.quantity ?? 1,
            createdAt: now,
          }))
        );
      }

      await this.recalculateTotals(orderId, tx);
      await this.bumpRevision(orderId, tx, expectedRevision);
      return this.getOrderDetail(orderId, tx, tenantId);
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
   *
   * CONCURRENCY / IDEMPOTENCY (see the inline comment on the `SELECT … FOR
   * UPDATE` below): safe to re-apply **and** safe to apply concurrently. Two
   * overlapping calls for the same items serialize on the order_items row
   * locks, so exactly one of them observes the items as 'pending' and creates
   * production tickets; the other observes them as already 'sent' and creates
   * none. This matters because SyncService applies the business effect BEFORE
   * its inbox dedup insert and the Gateway's outbox worker retries, so a
   * genuinely concurrent redelivery of the same `order.sent_to_kitchen.offline`
   * event is a real scenario — not a theoretical one.
   */
  async sendItemsToKitchen(
    orderId: string,
    itemIds: string[] | undefined,
    opts: {
      tenantId: string;
      employeeId?: string;
      expectedRevision?: number;
      guestTableId?: string;
    }
  ) {
    const { tenantId, employeeId, expectedRevision } = opts;
    return this.db.transaction(async (tx: any) => {
      const order = await this.ensureOrder(orderId, tx, tenantId);
      this.assertGuestOwnsOrder(order, opts.guestTableId);
      if (order.status === 'closed' || order.status === 'voided' || order.status === 'cancelled') {
        throw new BadRequestException(`Narudžba je ${order.status} - nije moguće slati u kuhinju`);
      }
      // Same rule as addItem: once a till adopted the order, sending is the till's job.
      if (opts.guestTableId && order.adoptedByDeviceId) {
        throw new ConflictException(GUEST_ORDER_ADOPTED_MESSAGE);
      }
      this.assertNotStale(order, expectedRevision);
      const now = new Date();

      // undefined → šalje sve pending; prazan niz → ništa.
      // `.for('update')` here as well as on the guard select below: the row set this
      // branch resolves is exactly the row set it is about to send, so it must be the
      // locked one. Postgres re-evaluates `status = 'pending'` after acquiring each lock
      // (EvalPlanQual), so a concurrent sender that already flipped these rows to 'sent'
      // leaves us with an empty target list rather than a stale "pending" snapshot.
      const targetIds =
        itemIds === undefined
          ? (
              await tx
                .select()
                .from(schema.orderItems)
                .where(
                  and(
                    eq(schema.orderItems.orderId, orderId),
                    eq(schema.orderItems.status, 'pending')
                  )
                )
                .orderBy(schema.orderItems.id)
                .for('update')
            ).map((i: any) => i.id)
          : itemIds;

      if (!targetIds.length) return this.getOrderDetail(orderId, tx, tenantId);

      // Idempotency guard: only items that are still 'pending' right now actually transition
      // and get a production ticket. This makes a redelivery of the *same* explicit itemIds
      // safe (e.g. cloud-api's SyncService replaying `order.sent_to_kitchen.offline` after a
      // Gateway retry) — without this, re-running the loop below on already-'sent' items would
      // set the same status again (harmless) but createProductionTickets would insert a
      // *second* ticket for the same round (not harmless). Also correct for the ordinary
      // cloud-direct caller: retrying the same POST /send-to-kitchen twice no longer double-tickets.
      //
      // `.for('update')` makes that guard hold under CONCURRENT delivery too, not just
      // sequential retries. Without the row lock, under Postgres' default READ COMMITTED
      // both transactions read status 'pending' at the same instant, both compute a
      // non-empty `newlySentIds`, and both call createProductionTickets — duplicate kitchen
      // tickets for one round. The UPDATEs below serialize but neither transaction aborts,
      // so nothing surfaces the problem. `FOR UPDATE` makes the second transaction block on
      // the first one's locks and then re-read the *committed* rows (READ COMMITTED
      // re-checks the latest row version after locking), so it sees 'sent' and creates
      // nothing. Note the `(source_round_id, station_id)` unique index on production_tickets
      // does NOT cover this case — `sourceRoundId` is a freshly generated UUID per call, so
      // two concurrent calls produce two different round ids and both inserts succeed. The
      // lock is the guarantee; the index only guards a retry *within* one round.
      //
      // `.orderBy(id)` on both locking selects gives a deterministic lock acquisition order,
      // so two overlapping calls with differently-ordered/overlapping id sets can't deadlock.
      // Scoped by orderId as well as id: `itemIds` is caller-supplied, so without this an
      // employee could pass the UUID of an item on ANOTHER order (or another tenant's order)
      // and have it treated as newly-sent. The UPDATE below is already orderId-scoped so the
      // foreign row would not flip status — but `createProductionTickets` re-selects these ids
      // and snapshots their name/quantity/note/modifiers onto a ticket owned by THIS order's
      // tenant and location, i.e. another business's line items rendered on our KDS board.
      const currentRows: Array<{ id: string; status: string }> = await tx
        .select({ id: schema.orderItems.id, status: schema.orderItems.status })
        .from(schema.orderItems)
        .where(
          and(eq(schema.orderItems.orderId, orderId), inArray(schema.orderItems.id, targetIds))
        )
        .orderBy(schema.orderItems.id)
        .for('update');
      const newlySentIds = currentRows
        .filter((row) => row.status === 'pending')
        .map((row) => row.id);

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
        await this.createProductionTickets(tx, {
          order,
          orderItemIds: newlySentIds,
          employeeId,
          now,
        });
      }

      await this.bumpRevision(orderId, tx, expectedRevision);
      return this.getOrderDetail(orderId, tx, tenantId);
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
    params: { order: any; orderItemIds: string[]; employeeId?: string; now: Date }
  ): Promise<void> {
    const { order, orderItemIds, employeeId, now } = params;

    // Scoped by the ticket's own order as well as by id — defence in depth alongside the
    // same scoping on the caller's locking select. These rows' name/quantity/note/modifier
    // values are snapshotted onto a ticket owned by `order`'s tenant and location, so an
    // unscoped lookup would render another order's (or another tenant's) line items on this
    // location's KDS board.
    const items = await tx
      .select()
      .from(schema.orderItems)
      .where(
        and(eq(schema.orderItems.orderId, order.id), inArray(schema.orderItems.id, orderItemIds))
      );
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
      const [tableRow] = await tx
        .select()
        .from(schema.tables)
        .where(eq(schema.tables.id, order.tableId))
        .limit(1);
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
        .where(
          and(
            eq(schema.kitchenStations.code, stationCode),
            eq(schema.kitchenStations.locationId, order.locationId)
          )
        )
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
        }))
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

  /** Statuses from which an order may still be finished after the licence expired. */
  private static readonly LAPSED_FINISHABLE = new Set([
    'open',
    'sent',
    'in_progress',
    'ready',
    'served',
  ]);

  private static readonly VALID_ORDER_STATUSES = new Set([
    'draft',
    'open',
    'sent',
    'in_progress',
    'ready',
    'served',
    'closed',
    'voided',
    'cancelled',
  ]);

  /**
   * Promeni status narudžbe (atomski, sa optimističkim zaključavanjem).
   */
  async changeStatus(
    orderId: string,
    toStatus: string,
    opts: {
      tenantId: string;
      employeeId?: string;
      note?: string;
      expectedRevision?: number;
      /**
       * Manager override to close a bill that is not fully paid. The CALLER must have verified
       * orders.force_close (the route guard does) and pass the AUTHENTICATED principal as
       * `employeeId`, never a body field; the reason is mandatory and lands in
       * order_status_history and audit_logs.
       */
      forceClose?: { reason: string };
      /**
       * Set while the licence is expired: only an order already in the kitchen (sent onwards) may
       * move, so nothing new starts. Checked in the transaction against the row, not the caller.
       */
      lapsedFinish?: boolean;
      /** The licence behind lapsedFinish, so the 402 names the real reason (expired vs blocked). */
      licence?: Pick<RequestLicence, 'state' | 'reason'>;
    }
  ) {
    const { tenantId, employeeId, note, expectedRevision, forceClose, lapsedFinish, licence } =
      opts;
    if (!OrderService.VALID_ORDER_STATUSES.has(toStatus)) {
      throw new BadRequestException(`Nepoznat status narudžbe: ${toStatus}`);
    }
    if (forceClose && toStatus !== 'closed') {
      throw new BadRequestException('Prinudno zatvaranje važi samo za prelaz u status closed');
    }
    const forceReason = forceClose?.reason?.trim();
    if (forceClose && !forceReason) {
      throw new BadRequestException('Prinudno zatvaranje zahteva razlog');
    }
    return this.db.transaction(async (tx: any) => {
      const order = await this.ensureOrder(orderId, tx, tenantId);
      const fromStatus = order.status as string;
      if (fromStatus === toStatus) return this.getOrderDetail(orderId, tx, tenantId);

      if (
        lapsedFinish &&
        (forceClose ||
          !OrderService.LAPSED_FINISHABLE.has(fromStatus) ||
          // An open bill (items never sent) may be paid and closed, never sent to the kitchen.
          (fromStatus === 'open' && toStatus !== 'closed'))
      ) {
        // forceClose would close an unpaid bill without any money: after an expiry a bill is closed
        // only by being paid in full (the claim in closeOrderIfFullyPaid).
        // draft was never started: finishing it would start new work.
        throw licenceRefusal(licence ?? { state: 'EXPIRED', reason: 'expired' });
      }
      const allowed = OrderService.ALLOWED_TRANSITIONS[fromStatus];
      if (!allowed || !allowed.has(toStatus)) {
        throw new BadRequestException(`Nedozvoljen prelazak ${fromStatus} → ${toStatus}`);
      }
      this.assertNotStale(order, expectedRevision);
      const now = new Date();

      if (toStatus === 'closed') {
        // Closing is the SAME claim a payment uses (UPDATE ... WHERE open AND paid >= total), so a
        // bill with money still owed cannot be closed from here: revenue without a payment, a
        // fiscal receipt or a stock deduction. A total of 0 (comped / emptied) is a settled bill.
        const closed = await closeOrderIfFullyPaid(tx, {
          orderId,
          tenantId,
          inventory: this.inventory,
          requirePayment: false,
          force: forceClose ? { reason: forceReason as string } : undefined,
        });
        if (!closed) {
          // Lost the claim: either it was closed/ended meanwhile (a concurrent close won -- same
          // answer as the no-op above, nothing written twice) or it is simply unpaid.
          const current = await this.ensureOrder(orderId, tx, tenantId);
          if (current.status === 'closed') return this.getOrderDetail(orderId, tx, tenantId);
          if (['voided', 'cancelled'].includes(current.status as string)) {
            throw new BadRequestException(`Nedozvoljen prelazak ${current.status} → closed`);
          }
          throw new ConflictException(
            'Račun nije plaćen u celosti — naplatite ga, ili ga prinudno zatvorite uz dozvolu i razlog'
          );
        }
        // Everything below reads the row the claim RETURNED, not the earlier unlocked read. A throw
        // rolls the whole transaction back, claim and stock consumption included.
        const total = Number(closed.totalMinor);
        const paid = Number(closed.paidMinor);
        if (forceClose && total > 0 && paid >= total) {
          throw new ConflictException(
            'Račun je već plaćen — prinudno zatvaranje nije potrebno, zatvorite ga običnim putem'
          );
        }
        // A total of 0 is a settled bill only when something was actually served and comped /
        // voided: an empty "sent" bill (send-to-kitchen with no items) is not revenue-neutral, it
        // is nothing. Needs at least one live line, or the manager override with a reason.
        const zero = total === 0 && !forceClose;
        if (zero) {
          const [live] = await tx
            .select({ id: schema.orderItems.id })
            .from(schema.orderItems)
            .where(
              and(
                eq(schema.orderItems.orderId, orderId),
                sql`${schema.orderItems.status} <> 'voided'`
              )
            )
            .limit(1);
          if (!live) {
            throw new ConflictException(
              'Račun nema nijednu aktivnu stavku — poništite ga ili ga prinudno zatvorite uz razlog'
            );
          }
        }
        const action = forceClose ? 'order.force_close' : zero ? 'order.close_zero' : null;
        const historyNote = forceClose
          ? `Prinudno zatvaranje bez uplate: ${forceReason}`
          : zero
            ? 'Zatvaranje računa sa totalom 0 bez uplate'
            : note;
        await this.recordStatus(tx, orderId, fromStatus as any, 'closed', employeeId, historyNote);
        if (action) {
          await tx.insert(schema.auditLogs).values({
            id: crypto.randomUUID(),
            tenantId,
            actorType: 'employee',
            actorId: employeeId ?? null,
            action,
            resourceType: 'order',
            resourceId: orderId,
            locationId: closed.locationId,
            before: { status: fromStatus, totalMinor: total, paidMinor: paid },
            after: { status: 'closed' },
            metadata: forceClose ? { reason: forceReason } : { reason: historyNote },
            createdAt: now,
          });
        }
        await this.bumpRevision(orderId, tx, expectedRevision);
        return this.getOrderDetail(orderId, tx, tenantId);
      }

      // The UPDATE is the guard: it only applies if the row is still in the status we validated the
      // transition against, so two concurrent changes cannot both pass a stale read.
      const [moved] = await tx
        .update(schema.orders)
        .set({ status: toStatus as any, updatedAt: now })
        .where(
          and(
            eq(schema.orders.id, orderId),
            eq(schema.orders.tenantId, tenantId),
            eq(schema.orders.status, fromStatus as any)
          )
        )
        .returning({ id: schema.orders.id });
      if (!moved) {
        throw new ConflictException(
          'Narudžba je istovremeno izmenjena — osvežite podatke i pokušajte ponovo'
        );
      }

      await this.recordStatus(tx, orderId, fromStatus as any, toStatus as any, employeeId, note);

      // Free the table when this bill ends -- unless another bill on it is still open (D1).
      if (['voided', 'cancelled'].includes(toStatus) && order.tableId) {
        await releaseTableIfNoOpenBill(tx, {
          tableId: order.tableId,
          locationId: order.locationId,
          now,
        });
      }

      await this.bumpRevision(orderId, tx, expectedRevision);
      return this.getOrderDetail(orderId, tx, tenantId);
    });
  }

  /**
   * Poništi (void) pojedinačnu stavku.
   *
   * Cancel delta event (FAZA 3 §28-35, closes the "Cancel / change delta
   * events" Deferred item from docs/superpowers/specs/2026-08-18-production-ticket-model.md
   * §10): if this `order_items` row was already dispatched to a station
   * (i.e. it has one or more non-cancelled/non-completed
   * `production_ticket_items` rows), voiding it now ALSO marks those ticket
   * items `cancelled` (audit trail: `cancelledAt`/`cancelReason`, never a
   * delete — matches the existing `cancelledAt` column's intent), re-derives
   * the parent `ProductionTicket.status` from its remaining siblings via the
   * same `deriveTicketStatus` function `KdsService.bumpItem` uses, and pushes
   * a live board-changed event over the KDS WS gateway — a cook must see the
   * item disappear/gray out without waiting for the next poll. Without this,
   * the ticket item snapshot would silently go stale relative to
   * `order_items` (the exact gap the design doc called out).
   *
   * If cancelling the LAST still-active item on a ticket makes every
   * remaining (non-cancelled) item on it `ready` — i.e. the ticket derives to
   * `ready` where it wasn't before — this also runs the same Expo
   * "order fully ready" exactly-once check `bumpItem` runs, so cancelling an
   * item can legitimately be the action that completes an order's readiness.
   */
  async voidItem(
    orderId: string,
    itemId: string,
    opts: {
      tenantId: string;
      reason?: string;
      employeeId?: string;
      expectedRevision?: number;
      /**
       * Whether the caller may void an item already SENT to the kitchen
       * (orders.cancel_sent_item). A pending item needs only orders.add_item, which the route
       * guard already checked. Required: forgetting it must not mean "allowed". Enforced in the
       * claiming UPDATE below, so a line sent between the permission lookup and the write is
       * still refused.
       */
      allowSent: boolean;
    }
  ) {
    const { tenantId, reason, employeeId, expectedRevision, allowSent } = opts;
    let boardChanged: { tenantId: string; locationId: string; stationId: string } | null = null;
    let orderReady: {
      tenantId: string;
      locationId: string;
      orderId: string;
      orderNumber: number;
      tableId: string | null;
      tableDisplayName: string | null;
    } | null = null;

    const result = await this.db.transaction(async (tx: any) => {
      await this.ensureOrder(orderId, tx, tenantId);
      // Already voided: nothing to do, whatever state the order is in now. Checked before the
      // open-order claim so a redelivered `order.item_voided.offline` (sync effects re-run on
      // every delivery) is a no-op even after the order has since been paid and closed.
      const [existing] = await tx
        .select({ status: schema.orderItems.status })
        .from(schema.orderItems)
        .where(and(eq(schema.orderItems.id, itemId), eq(schema.orderItems.orderId, orderId)))
        .limit(1);
      if (existing?.status === 'voided') return this.getOrderDetail(orderId, tx, tenantId);

      const order = await this.claimOpenOrderForItemChange(
        tx,
        orderId,
        tenantId,
        (status) => `Narudžba je ${status} - nije moguće poništavati stavke`
      );
      this.assertNotStale(order, expectedRevision);
      // A line someone already paid for (split by items) is not voided from under them: the
      // payment is voided first. The order row is claimed above, so no new allocation can land
      // between this read and the void below.
      if ((await itemAllocatedMinor(tx, { orderId, tenantId, orderItemIds: [itemId] })) > 0) {
        throw new ItemHasPaymentError();
      }
      const now = new Date();
      const [item] = await tx
        .update(schema.orderItems)
        .set({ status: 'voided', voidedAt: now, voidReason: reason, updatedAt: now })
        .where(
          and(
            eq(schema.orderItems.id, itemId),
            eq(schema.orderItems.orderId, orderId),
            // The claim: two concurrent voids of one item cannot both write history.
            sql`${schema.orderItems.status} <> 'voided'`,
            // Without orders.cancel_sent_item only a line not yet sent may be voided. An
            // ALLOW-list: the kitchen moves lines on to preparing/ready/served, and a deny-list of
            // 'sent' alone let a waiter void a dish being cooked or already served.
            allowSent ? undefined : sql`${schema.orderItems.status} = 'pending'`
          )
        )
        .returning();

      if (!item) {
        // A concurrent void of the same item won the claim while this call waited on the
        // order row: the outcome the caller asked for exists, so answer with it.
        const [again] = await tx
          .select({ status: schema.orderItems.status })
          .from(schema.orderItems)
          .where(and(eq(schema.orderItems.id, itemId), eq(schema.orderItems.orderId, orderId)))
          .limit(1);
        if (again?.status === 'voided') return this.getOrderDetail(orderId, tx, tenantId);
        // Exists, not voided, not pending, and the caller may not void past-pending lines.
        if (again && again.status !== 'pending' && !allowSent) {
          throw new ForbiddenException('Nemate dozvolu za storniranje stavke poslate u kuhinju.');
        }
        // The order exists (ensureOrder passed under this tenant); the item does not.
        if (!again) throw new OrderItemNotFoundError();
        throw new NotFoundException('Stavka nije pronađena');
      }
      // A voided item cancels the price gap recorded for it (same transaction).
      await tx
        .update(schema.orderPriceDifferences)
        .set({ status: 'written_off', resolvedAt: now, resolutionNote: 'Stavka stornirana' })
        .where(
          and(
            eq(schema.orderPriceDifferences.orderItemId, item.id),
            eq(schema.orderPriceDifferences.tenantId, tenantId),
            eq(schema.orderPriceDifferences.status, 'open')
          )
        );
      // Zabeleži ko je poništio stavku kroz postojeći history slog narudžbe.
      await this.recordStatus(
        tx,
        orderId,
        order.status as string,
        order.status as string,
        employeeId,
        `Poništena stavka ${item.id}${reason ? `: ${reason}` : ''}`
      );

      // --- Cancel delta event onto the KDS ticket item(s), if dispatched ---
      const ticketItems = await tx
        .select()
        .from(schema.productionTicketItems)
        .where(eq(schema.productionTicketItems.sourceOrderItemId, itemId));
      const activeTicketItems = ticketItems.filter(
        (ti: any) => ti.status !== 'cancelled' && ti.status !== 'completed'
      );

      for (const ti of activeTicketItems) {
        await tx
          .update(schema.productionTicketItems)
          .set({
            status: 'cancelled',
            cancelledAt: now,
            cancelReason: reason ?? null,
            version: sql`${schema.productionTicketItems.version} + 1`,
            updatedAt: now,
          })
          .where(eq(schema.productionTicketItems.id, ti.id));

        const [ticket] = await tx
          .select()
          .from(schema.productionTickets)
          .where(eq(schema.productionTickets.id, ti.productionTicketId))
          .limit(1);
        if (!ticket) continue;

        const siblings = await tx
          .select()
          .from(schema.productionTicketItems)
          .where(eq(schema.productionTicketItems.productionTicketId, ticket.id));
        const siblingStatuses = siblings.map((s: any) => (s.id === ti.id ? 'cancelled' : s.status));
        const derivedStatus = deriveTicketStatus(siblingStatuses);
        const wasReady = ticket.status === 'ready';
        const ticketSet: Record<string, unknown> = {
          status: derivedStatus,
          updatedAt: now,
          version: sql`${schema.productionTickets.version} + 1`,
        };
        if (derivedStatus === 'ready' && !wasReady) ticketSet.readyAt = now;
        await tx
          .update(schema.productionTickets)
          .set(ticketSet)
          .where(eq(schema.productionTickets.id, ticket.id));

        boardChanged = {
          tenantId: order.tenantId as string,
          locationId: order.locationId as string,
          stationId: ticket.stationId as string,
        };

        // Same Expo "fully ready" exactly-once check bumpItem runs — a cancel
        // can be the action that makes the LAST remaining items on a ticket
        // all-ready, so it must be checked here too, not just in bumpItem.
        if (derivedStatus === 'ready' && !wasReady) {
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
      }

      await this.recalculateTotals(orderId, tx);
      // Voiding an item after a partial payment can drop the total to what was
      // already paid; no payment could close that order any more.
      await closeOrderIfFullyPaid(tx, { orderId, tenantId, inventory: this.inventory });
      await this.bumpRevision(orderId, tx, expectedRevision);
      return this.getOrderDetail(orderId, tx, tenantId);
    });

    if (boardChanged) this.kdsEvents.emitBoardChanged(boardChanged);
    if (orderReady) this.kdsEvents.emitOrderReady(orderReady);
    return result;
  }

  /**
   * Izmeni količinu stavke (FAZA 3 §28-35 change-delta half of "Cancel /
   * change delta events" — see `voidItem`'s doc comment for the cancel
   * half). Preračunava cenu stavke (`calculateOrderItemTotals`, isti helper
   * kao `addItem`) i, ako je stavka već poslata u kuhinju, upisuje novu
   * `quantitySnapshot` na SVAKI njen još-aktivan `ProductionTicketItem` i
   * pushuje `board:changed` na KDS WS gateway — kuhinja odmah vidi novu
   * količinu, ne mora da čeka sledeći poll. Ne postoji ranije nijedan
   * endpoint za izmenu količine posle send-to-kitchen — ovo je nov, minimalan
   * put koji ne dira ništa drugo (statusi/prelasci ostaju nepromenjeni,
   * samo `quantitySnapshot`/cena).
   */
  async updateItemQuantity(
    orderId: string,
    itemId: string,
    quantity: number,
    opts: {
      tenantId: string;
      employeeId?: string;
      expectedRevision?: number;
      reason?: string;
      // Required, not optional: the caller must decide it for the authenticated principal
      // (orders.cancel_sent_item), as voidItem's allowSent. Lowering the quantity of a line already
      // sent is a partial void; raising it, or changing a line not yet sent, needs nothing more.
      allowReduceSent: boolean;
    }
  ) {
    const { tenantId, employeeId, expectedRevision, reason, allowReduceSent } = opts;
    if (!Number.isInteger(quantity) || quantity <= 0) {
      throw new BadRequestException('Količina mora biti pozitivan ceo broj');
    }
    let boardChanged: { tenantId: string; locationId: string; stationId: string } | null = null;

    const result = await this.db.transaction(async (tx: any) => {
      await this.ensureOrder(orderId, tx, tenantId);
      const order = await this.claimOpenOrderForItemChange(
        tx,
        orderId,
        tenantId,
        (status) => `Narudžba je ${status} - nije moguće menjati stavke`
      );
      this.assertNotStale(order, expectedRevision);

      const [item] = await tx
        .select()
        .from(schema.orderItems)
        .where(and(eq(schema.orderItems.id, itemId), eq(schema.orderItems.orderId, orderId)))
        .limit(1);
      if (!item) throw new NotFoundException('Stavka nije pronađena');
      if (item.status === 'voided' || item.status === 'cancelled') {
        throw new BadRequestException('Poništena stavka ne može da promeni količinu');
      }

      const now = new Date();
      const previousQuantity = item.quantity as number;
      const reducesSent = quantity < previousQuantity && item.status !== 'pending';
      const cleanReason = reason?.trim();
      if (reducesSent) {
        if (!allowReduceSent) {
          throw new ForbiddenException(
            'Nemate dozvolu za smanjenje količine stavke poslate u kuhinju.'
          );
        }
        if (!cleanReason) {
          throw new BadRequestException('Razlog je obavezan za smanjenje poslate stavke');
        }
      }

      const modifierRows = await tx
        .select()
        .from(schema.orderItemModifiers)
        .where(eq(schema.orderItemModifiers.orderItemId, itemId));
      const totals = calculateOrderItemTotals({
        quantity,
        unitPriceMinor: item.unitPriceMinor,
        taxRateBps: item.taxRateBps,
        discountMinor: item.discountMinor,
        modifiers: modifierRows.map((m: any) => ({
          priceDeltaMinor: m.priceDeltaMinor,
          quantity: m.quantity,
        })),
      });

      // Split by items: the line may not drop below what was already charged to it. The order row
      // was claimed above, so no payer can slip an allocation in between this read and the write.
      await assertLineStaysCovered(tx, {
        orderId,
        tenantId,
        orderItemId: itemId,
        oldLineTotalMinor: item.lineTotalMinor,
        newLineTotalMinor: totals.totalMinor,
      });

      // The claim: the quantity and status the checks above read. A concurrent change (the kitchen
      // moved the line on, a send flipped it from pending, another edit) makes this match nothing
      // instead of overwriting it.
      const [changed] = await tx
        .update(schema.orderItems)
        .set({
          quantity,
          taxMinor: totals.taxMinor,
          discountMinor: totals.discountMinor,
          lineTotalMinor: totals.totalMinor,
          updatedAt: now,
        })
        .where(
          and(
            eq(schema.orderItems.id, itemId),
            eq(schema.orderItems.orderId, orderId),
            eq(schema.orderItems.quantity, previousQuantity),
            eq(schema.orderItems.status, item.status)
          )
        )
        .returning({ id: schema.orderItems.id });
      if (!changed) {
        throw new ConflictException('Stavka je u međuvremenu izmenjena, osvežite račun.');
      }

      // --- Change delta event onto the KDS ticket item(s), if dispatched ---
      const ticketItems = await tx
        .select()
        .from(schema.productionTicketItems)
        .where(eq(schema.productionTicketItems.sourceOrderItemId, itemId));
      const activeTicketItems = ticketItems.filter(
        (ti: any) => ti.status !== 'cancelled' && ti.status !== 'completed'
      );
      if (activeTicketItems.length) {
        for (const ti of activeTicketItems) {
          await tx
            .update(schema.productionTicketItems)
            .set({
              quantitySnapshot: quantity,
              version: sql`${schema.productionTicketItems.version} + 1`,
              updatedAt: now,
            })
            .where(eq(schema.productionTicketItems.id, ti.id));
        }
        const [ticket] = await tx
          .select()
          .from(schema.productionTickets)
          .where(eq(schema.productionTickets.id, activeTicketItems[0].productionTicketId))
          .limit(1);
        if (ticket) {
          boardChanged = {
            tenantId: order.tenantId as string,
            locationId: order.locationId as string,
            stationId: ticket.stationId as string,
          };
        }
      }
      if (activeTicketItems.length || reducesSent) {
        await this.recordStatus(
          tx,
          orderId,
          order.status as string,
          order.status as string,
          employeeId,
          `Izmenjena količina stavke ${itemId}: ${previousQuantity} → ${quantity}${
            reducesSent ? `: ${cleanReason}` : ''
          }`
        );
      }
      if (reducesSent) {
        await tx.insert(schema.auditLogs).values({
          id: crypto.randomUUID(),
          tenantId,
          actorType: 'employee',
          actorId: employeeId ?? null,
          action: 'order.item_quantity_reduced',
          resourceType: 'order_item',
          resourceId: itemId,
          locationId: order.locationId as string,
          before: { quantity: previousQuantity, status: item.status },
          after: { quantity },
          metadata: { orderId, reason: cleanReason },
          createdAt: now,
        });
      }

      await this.recalculateTotals(orderId, tx);
      // Same as voidItem: a lower quantity can leave paid >= total.
      await closeOrderIfFullyPaid(tx, { orderId, tenantId, inventory: this.inventory });
      await this.bumpRevision(orderId, tx, expectedRevision);
      return this.getOrderDetail(orderId, tx, tenantId);
    });

    if (boardChanged) this.kdsEvents.emitBoardChanged(boardChanged);
    return result;
  }

  /**
   * Otkaži (cancel) narudžbu.
   */
  async cancelOrder(
    orderId: string,
    opts: {
      tenantId: string;
      employeeId?: string;
      reason?: string;
      expectedRevision?: number;
    }
  ) {
    const { tenantId, employeeId, reason, expectedRevision } = opts;
    return this.changeStatus(orderId, 'cancelled', {
      tenantId,
      employeeId,
      note: reason,
      expectedRevision,
    });
  }

  /**
   * Zatvori narudžbu.
   */
  async closeOrder(
    orderId: string,
    opts: {
      tenantId: string;
      employeeId?: string;
      expectedRevision?: number;
      forceClose?: { reason: string };
      /** Set while the licence is genuinely expired: see changeStatus. */
      lapsedFinish?: boolean;
      licence?: Pick<RequestLicence, 'state' | 'reason'>;
    }
  ) {
    const { tenantId, employeeId, expectedRevision, forceClose, lapsedFinish, licence } = opts;
    return this.changeStatus(orderId, 'closed', {
      tenantId,
      employeeId,
      expectedRevision,
      forceClose,
      lapsedFinish,
      licence,
    });
  }

  /**
   * Ažuriraj napojnicu.
   */
  async setTip(
    orderId: string,
    tipMinor: number,
    opts: { tenantId: string; expectedRevision?: number }
  ) {
    const { tenantId, expectedRevision } = opts;
    if (!Number.isInteger(tipMinor) || tipMinor < 0) {
      throw new BadRequestException('Napojnica mora biti nenegativan ceo iznos');
    }
    return this.db.transaction(async (tx: any) => {
      const order = await this.ensureOrder(orderId, tx, tenantId);
      if (order.status === 'closed' || order.status === 'voided' || order.status === 'cancelled') {
        throw new BadRequestException(
          `Narudžba je ${order.status} - nije moguće menjati napojnicu`
        );
      }
      this.assertNotStale(order, expectedRevision);
      const now = new Date();
      await tx
        .update(schema.orders)
        .set({ tipMinor, updatedAt: now })
        .where(eq(schema.orders.id, orderId));
      await this.recalculateTotals(orderId, tx);
      await this.bumpRevision(orderId, tx, expectedRevision);
      return this.getOrderDetail(orderId, tx, tenantId);
    });
  }

  // -----------------------------------------------------------------------
  // Pomoćne metode
  // -----------------------------------------------------------------------

  private async getOrderDetail(id: string, client: any, tenantId: string) {
    const [order] = await client
      .select()
      .from(schema.orders)
      .where(and(eq(schema.orders.id, id), eq(schema.orders.tenantId, tenantId)))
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

  /**
   * `tenantId`, kad je prosleđen, ograničava lookup na narudžbe TOG tenanta —
   * isti IDOR-safety razlog kao `getOrderDetail`'s tenantId param (sprečava
   * zaposlenog jednog tenanta da po pogađanom/poznatom ID-u čita ili menja
   * narudžbu drugog tenanta preko bilo koje mutacije koja prolazi kroz
   * `ensureOrder`: addItem, sendItemsToKitchen, changeStatus, voidItem,
   * updateItemQuantity, setTip).
   */
  /** Per-line payment balances for split-by-items (GET /orders/:id/item-balances). */
  async getItemBalances(orderId: string, tenantId: string) {
    const balances = await loadItemBalances(this.db, { orderId, tenantId });
    if (!balances) throw new NotFoundException('Narudžba nije pronađena');
    return balances;
  }

  private async ensureOrder(id: string, client: any, tenantId: string) {
    const [order] = await client
      .select()
      .from(schema.orders)
      .where(and(eq(schema.orders.id, id), eq(schema.orders.tenantId, tenantId)))
      .limit(1);
    if (!order) throw new NotFoundException('Narudžba nije pronađena');
    return order;
  }

  /**
   * A QR guest token is minted for one table. Another table's bill (same tenant) is answered like a
   * missing one: 404, before anything is written, so its existence is not revealed either.
   */
  private assertGuestOwnsOrder(order: { tableId: string | null }, guestTableId?: string): void {
    if (guestTableId && order.tableId !== guestTableId) {
      throw new NotFoundException('Narudžba nije pronađena');
    }
  }

  private async locationBusinessDate(tx: any, locationId: string, now: Date): Promise<string> {
    const [loc] = await tx
      .select({ timezone: schema.locations.timezone })
      .from(schema.locations)
      .where(eq(schema.locations.id, locationId))
      .limit(1);
    return localBusinessDate(now, loc?.timezone);
  }

  private async nextOrderNumber(
    client: any,
    locationId: string,
    businessDate?: string
  ): Promise<number> {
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

    const totals = sumTotals(itemTotals, 0);

    // tip_minor is owned by payments (captures add to it atomically), so it is
    // neither written here nor read ahead of time: the total adds the row's tip
    // at write time. Writing back a tip read earlier lost a concurrent payment's
    // tip increment.
    await client
      .update(schema.orders)
      .set({
        subtotalMinor: totals.subtotalMinor,
        taxMinor: totals.taxMinor,
        discountMinor: totals.discountMinor,
        totalMinor: sql`${totals.totalMinor} + ${schema.orders.tipMinor}`,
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
  private async bumpRevision(
    orderId: string,
    client: any = this.db,
    expectedRevision?: number
  ): Promise<void> {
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
      throw new ConflictException(
        'Narudžba je istovremeno izmenjena — osvežite podatke i pokušajte ponovo'
      );
    }
  }

  /**
   * Claims an open order row for a change to its items (void, quantity). Same
   * pattern as addItem: the conditional UPDATE is the status guard and takes
   * the row lock, so a payment that closes the order either commits first (the
   * claim matches nothing and we refuse) or waits for this transaction (and
   * sees the new total). A status read alone let the totals UPDATE land on an
   * order a concurrent payment had just closed, leaving total != paid.
   */
  private async claimOpenOrderForItemChange(
    tx: any,
    orderId: string,
    tenantId: string,
    refusal: (status: string) => string
  ) {
    const [claimed] = await tx
      .update(schema.orders)
      .set({ updatedAt: new Date() })
      .where(
        and(eq(schema.orders.id, orderId), eq(schema.orders.tenantId, tenantId), orderIsOpen())
      )
      .returning();
    if (claimed) return claimed;
    const [current] = await tx
      .select({ status: schema.orders.status })
      .from(schema.orders)
      .where(and(eq(schema.orders.id, orderId), eq(schema.orders.tenantId, tenantId)))
      .limit(1);
    throw new OrderNotOpenError(refusal(String(current?.status ?? 'nepoznat')));
  }

  private assertNotStale(order: any, expectedRevision?: number): void {
    if (expectedRevision !== undefined && Number(order.revision) !== Number(expectedRevision)) {
      throw new ConflictException(
        'Narudžba je istovremeno izmenjena — osvežite podatke i pokušajte ponovo'
      );
    }
  }

  private async recordStatus(
    client: any,
    orderId: string,
    fromStatus: string | null,
    toStatus: string,
    employeeId?: string,
    note?: string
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

  /**
   * Returns the product row (used by addItem to fall back to its catalog
   * `kitchenStation` — see that call site's comment) so this validation
   * doesn't have to fetch the same row twice.
   */
  private async assertProductBelongsToTenant(
    client: any,
    productId: string | undefined,
    tenantId: string
  ): Promise<{ kitchenStation: string | null } | undefined> {
    if (!productId) return undefined;
    const product = await client.query.products.findFirst({
      where: (fields: any, { and, eq }: any) =>
        and(eq(fields.id, productId), eq(fields.tenantId, tenantId)),
    });
    if (!product) throw new BadRequestException('Proizvod ne pripada ovom tenantu');
    return product;
  }

  private async assertVariantBelongsToProduct(client: any, variantId: string, productId?: string) {
    const variant = await client.query.productVariants.findFirst({
      where: (fields: any, { eq }: any) => eq(fields.id, variantId),
    });
    if (!variant) throw new BadRequestException('Varijanta nije pronađena');
    if (productId && variant.productId !== productId) {
      throw new BadRequestException('Varijanta ne pripada ovom proizvodu');
    }
    return variant as { name: string; priceDeltaMinor: number };
  }

  /**
   * The `'catalog'` half of AddItemPriceSource: everything that decides what the guest pays is
   * read from the database. The product has already been checked to belong to the order's tenant
   * (assertProductBelongsToTenant), and modifiers are looked up ONLY among the groups attached to
   * that product — so a modifier id from another product, or from another tenant, is simply not
   * found and rejected, never priced.
   *
   * Out of scope, knowingly: price lists (none of the clients use them — every app shows
   * basePriceMinor, so honouring a price list here would change prices behind the cashier's
   * back). Sync of an item added offline is priced here too, so
   * if the catalog price changed while the event was queued, the cloud stores the NEW price and a
   * cash payment recorded offline against the old total can differ from the order total.
   */
  private async priceFromCatalog(
    tx: any,
    input: AddOrderItemInput,
    product: any,
    variant: { name: string; priceDeltaMinor: number } | undefined
  ): Promise<{
    unitPriceMinor: number;
    productName: string;
    variantName: string | undefined;
    modifiers: AddOrderItemInput['modifiers'];
  }> {
    if (!product) {
      throw new BadRequestException('Stavka mora biti artikal iz kataloga (nedostaje productId)');
    }
    if (product.isActive === false) {
      throw new BadRequestException('Artikal nije aktivan i ne može se naručiti');
    }
    if (variant && (variant as { isActive?: boolean }).isActive === false) {
      throw new BadRequestException('Varijanta nije aktivna i ne može se naručiti');
    }

    // Group rules run for EVERY catalog product that has groups, even when the request carries
    // no modifiers — otherwise sending nothing would bypass them. A group that needs a choice and
    // got none takes its default: the QR guest menu sends no modifiers and every seeded coffee /
    // pizza has a required group (see the spec's §4.4 note).
    const requested = input.modifiers ?? [];
    // Bounds on an otherwise-untyped list: this is the JSON payload of an offline sync event as
    // much as it is a cloud-direct request body, so nothing here can be trusted to already be a
    // small positive integer count of a reasonable-sized list — see the review finding that a
    // negative quantity lowers Σquantity below maxSelect while making Σdelta×quantity negative.
    if (requested.length > 20) {
      throw new BadRequestException('Najviše 20 modifikatora po stavci');
    }
    if (
      requested.some(
        (m) => !Number.isInteger(m.quantity ?? 1) || (m.quantity ?? 1) < 1 || (m.quantity ?? 1) > 10
      )
    ) {
      throw new BadRequestException('Količina modifikatora mora biti ceo broj od 1 do 10');
    }
    if (requested.some((m) => !m.modifierId)) {
      throw new BadRequestException('Modifikator mora postojati u katalogu (nedostaje modifierId)');
    }
    const links = await tx
      .select()
      .from(schema.productModifierGroups)
      .where(eq(schema.productModifierGroups.productId, product.id));
    const groupIds: string[] = links.map((link: any) => link.groupId);
    const groups: any[] = groupIds.length
      ? (
          await tx
            .select()
            .from(schema.modifierGroups)
            .where(inArray(schema.modifierGroups.id, groupIds))
        ).filter((g: any) => g.isActive !== false)
      : [];
    const activeGroupIds = groups.map((g) => g.id);
    const rows: any[] = activeGroupIds.length
      ? (
          await tx
            .select()
            .from(schema.modifiers)
            .where(inArray(schema.modifiers.groupId, activeGroupIds))
        ).filter((row: any) => row.isActive !== false)
      : [];
    const byId = new Map(rows.map((row) => [row.id, row]));

    const picked = new Map<string, Array<{ row: any; quantity: number }>>();
    for (const m of requested) {
      const row = byId.get(m.modifierId as string);
      if (!row) {
        throw new BadRequestException(
          `Modifikator ${m.modifierId} ne postoji za artikal „${product.name}“`
        );
      }
      const list = picked.get(row.groupId) ?? [];
      list.push({ row, quantity: m.quantity ?? 1 });
      picked.set(row.groupId, list);
    }

    const modifiers: NonNullable<AddOrderItemInput['modifiers']> = [];
    for (const group of groups) {
      let choices = picked.get(group.id) ?? [];
      const needsChoice = group.isRequired || group.minSelect > 0;
      if (choices.length === 0 && needsChoice) {
        const defaults = rows
          .filter((row) => row.groupId === group.id && row.isDefault)
          .slice(0, Math.max(group.minSelect, 1));
        if (defaults.length === 0) {
          throw new BadRequestException(`„${group.name}“: obavezan izbor`);
        }
        choices = defaults.map((row) => ({ row, quantity: 1 }));
      }
      const count = choices.reduce((sum, c) => sum + c.quantity, 0);
      if (count < group.minSelect) {
        throw new BadRequestException(`„${group.name}“: izaberite najmanje ${group.minSelect}`);
      }
      // NULL max_select = unlimited (migration 0055); minSelect above still applies.
      if (group.maxSelect !== null && count > group.maxSelect) {
        throw new BadRequestException(`„${group.name}“: najviše ${group.maxSelect}`);
      }
      for (const { row, quantity } of choices) {
        modifiers.push({
          modifierId: row.id,
          groupId: row.groupId,
          name: row.name,
          priceDeltaMinor: row.priceDeltaMinor,
          quantity,
        });
      }
    }

    const unitPriceMinor = product.basePriceMinor + (variant?.priceDeltaMinor ?? 0);
    // Catalog modifiers allow any integer delta (e.g. "Bez sira" as -5000), but the resulting
    // line price must not go negative. Mirrors the same guard in site-gateway's order-routes.ts
    // so an offline-priced item and its cloud re-price never disagree on whether it was
    // rejected.
    const modifierDeltaMinor = modifiers.reduce(
      (sum, m) => sum + (m.priceDeltaMinor ?? 0) * (m.quantity ?? 1),
      0
    );
    if (unitPriceMinor + modifierDeltaMinor < 0) {
      throw new BadRequestException('Cena stavke ne može biti negativna');
    }

    return {
      unitPriceMinor,
      productName: product.name,
      // No fallback to input.variantName: it is free text printed on the receipt and the kitchen
      // ticket, so without a real variant there is no variant label at all.
      variantName: variant?.name,
      modifiers: modifiers.length ? modifiers : undefined,
    };
  }

  private async assertLocationBelongsToTenant(client: any, locationId: string, tenantId: string) {
    const location = await client.query.locations.findFirst({
      where: (fields: any, { and, eq }: any) =>
        and(eq(fields.id, locationId), eq(fields.tenantId, tenantId)),
    });
    if (!location) throw new BadRequestException('Lokacija ne pripada ovom tenantu');
  }

  /**
   * guest-web submits a create on every "Pošalji". Two rules, decided under the table row locks
   * (OrderAdoptionService takes the same lock before its claim, so the two serialize):
   *  - a staff-managed table -- a bill a till adopted, or one the till itself opened (marked when
   *    its offline create synced) -- refuses the guest with the message guest-web shows: a new
   *    guest bill there would sit in the cloud only and never be charged at the till;
   *  - otherwise an open guest bill already at the table is returned, so the guest keeps adding
   *    to ONE bill (review N2a). Null: no open bill, the caller creates one.
   * Both the guest's token table and the table named in the body are checked.
   */
  private async guestTableBill(
    tx: any,
    tenantId: string,
    guest: { guestTableId: string },
    bodyTableId: string | undefined
  ) {
    // Both ids are already vouched for: the token's by GuestService, the body's by
    // assertTableBelongsToLocation just above (tables carry no tenant column of their own).
    const tableIds = [...new Set([guest.guestTableId, bodyTableId].filter(Boolean))] as string[];
    await tx
      .select({ id: schema.tables.id })
      .from(schema.tables)
      .where(inArray(schema.tables.id, tableIds))
      .orderBy(schema.tables.id)
      .for('update');
    const [adopted] = await tx
      .select({ id: schema.orders.id })
      .from(schema.orders)
      .where(
        and(
          eq(schema.orders.tenantId, tenantId),
          inArray(schema.orders.tableId, tableIds),
          sql`${schema.orders.adoptedByDeviceId} IS NOT NULL`,
          orderIsOpen(),
          // A staff bill only keeps the table staff-managed while it is plausibly being served:
          // it has live items, or was opened in the last 12 hours. A forgotten, empty staff bill
          // must not block QR ordering at its table until someone closes it (review R4).
          sql`(EXISTS (SELECT 1 FROM order_items oi
                       WHERE oi.order_id = ${schema.orders.id} AND oi.status <> 'voided')
               OR ${schema.orders.openedAt} > now() - interval '12 hours')`
        )
      )
      .limit(1);
    if (adopted) throw new ConflictException(GUEST_ORDER_ADOPTED_MESSAGE);

    const [open] = await tx
      .select()
      .from(schema.orders)
      .where(
        and(
          eq(schema.orders.tenantId, tenantId),
          eq(schema.orders.tableId, guest.guestTableId),
          isNull(schema.orders.adoptedByDeviceId),
          orderIsOpen(),
          // Only today's guest bill (the location's business day) is continued. A bill an
          // earlier party left open is not reused for the next party -- it stays its own bill,
          // offered to the till (review R3).
          sql`(${schema.orders.openedAt} AT TIME ZONE ${LOCATION_TZ})::date
              = (now() AT TIME ZONE ${LOCATION_TZ})::date`
        )
      )
      .orderBy(asc(schema.orders.openedAt))
      .limit(1);
    return open ?? null;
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
    return hasPgErrorCode(err, PG_UNIQUE_VIOLATION);
  }

  private clampLimit(limit?: number): number {
    if (limit === undefined) return DEFAULT_PAGE_LIMIT;
    return Math.min(Math.max(Math.trunc(limit), 1), MAX_PAGE_LIMIT);
  }
}
