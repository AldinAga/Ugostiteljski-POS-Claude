import { randomUUID } from 'node:crypto';
import type Database from 'better-sqlite3';
import type { Logger } from '../../core/logger.js';
import type { CloudOrderSnapshot } from './cloud-order-client.js';
import { CLEAR_EMPLOYEE_ASSERTION_SQL } from '../outbox-bearer.js';
import { findMirrorItem } from '../kds/kds-cloud-mirror.js';
import { seedKdsItems } from '../kds/local-kds.service.js';
import { effectiveLineTotals } from './item-balances.js';

/** Operator-facing reason on events of a bill the cloud closed (outbox dead-letter list). */
export const STALE_DEAD_LETTER_REASON = 'račun zatvoren u oblaku';

export interface LocalOrderRow {
  id: string;
  tenant_id: string;
  location_id: string;
  table_id: string | null;
  area_id: string | null;
  employee_id: string | null;
  type: string;
  guest_count: number;
  currency: string;
  note: string | null;
  business_date: string;
  local_sequence: number;
  created_at: string;
  updated_at: string;
  /** Set once captured payments reach the item total (v13). Closed orders take no more items or payments. */
  closed_at: string | null;
  /** v15: set when the order was opened in the cloud (QR guest) and mirrored here. */
  adopted_at: string | null;
  /** v15: the cloud reported this order closed/cancelled; the local copy is never offered again. */
  stale_at: string | null;
  /** v35: how the bill was closed through the receipt choice; NULL = open or closed before it existed. */
  receipt_kind: string | null;
}

/** Cloud order statuses an adoptable (still collectable) bill can be in. */
const ADOPTABLE_STATUSES = new Set(['draft', 'open', 'sent', 'in_progress', 'ready', 'served']);
/** Cloud statuses after which a bill takes no more money (cloud-api orderIsOpen). */
const FINISHED_STATUSES = new Set(['closed', 'voided', 'cancelled']);
/** cloud-api payment_method_type: every tender a mirrored payment may carry. */
const KNOWN_PAYMENT_METHODS = new Set([
  'cash',
  'card',
  'voucher',
  'bank_transfer',
  'online',
  'other',
]);

/**
 * Why an adoption was refused. `status` is the HTTP answer: 404 when the order (or an id in it)
 * is not this device's to see -- indistinguishable from not existing -- and 409 for a state
 * conflict or a snapshot that does not add up.
 */
export class AdoptRefusedError extends Error {
  readonly status: 404 | 409;
  readonly code: 'ADOPT_REFUSED' | 'ORDER_CLOSED_LOCALLY' | 'NOT_FOUND';
  constructor(status: 404 | 409, code: AdoptRefusedError['code'], message: string) {
    super(message);
    this.name = 'AdoptRefusedError';
    this.status = status;
    this.code = code;
  }
}

export interface LocalOrderServiceOptions {
  /** IANA zone of the location: the business day turns at its midnight, not UTC's. */
  timeZone?: string;
  /** Clock, injectable for tests. */
  now?: () => Date;
}

export interface CreateLocalOrderInput {
  /** Client-generated durable id (see class doc). Generated here if the caller omits it. */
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
}

export interface LocalOrderItemRow {
  id: string;
  local_order_id: string;
  product_id: string | null;
  product_name: string;
  quantity: number;
  unit_price_minor: number;
  line_total_minor: number;
  status: string;
  kitchen_station: string | null;
  employee_id: string | null;
  modifiers_json: string;
  note: string | null;
  created_at: string;
  updated_at: string;
}

/** A single applied modifier on an order item (v12 — see task-4-brief.md). */
export interface LocalItemModifier {
  modifierId: string;
  name: string;
  priceDeltaMinor: number;
  quantity: number;
}

export interface AddLocalOrderItemInput {
  /** Client-generated durable id (see class doc). Generated here if the caller omits it. */
  id?: string;
  productId?: string;
  productName: string;
  quantity: number;
  unitPriceMinor: number;
  kitchenStation?: string;
  employeeId?: string;
  modifiers?: LocalItemModifier[];
  note?: string;
}

export interface SendLocalOrderToKitchenInput {
  employeeId?: string;
}

export interface LocalOrderWithItems {
  order: LocalOrderRow;
  items: LocalOrderItemRow[];
}

export interface LocalPaymentRow {
  id: string;
  local_order_id: string;
  tenant_id: string;
  location_id: string;
  method_type: string;
  amount_minor: number;
  tip_minor: number;
  currency: string;
  reference: string | null;
  employee_id: string | null;
  cash_session_id: string | null;
  created_at: string;
  /** v13: 'voided' rows stay for audit but no longer count toward the paid sum. */
  status: 'captured' | 'voided';
  voided_at: string | null;
  void_reason: string | null;
  /** v15: 1 = captured in the cloud before adoption; never synced, never voidable here. */
  adopted: number;
}

export interface LocalPaymentSummary {
  totalMinor: number;
  paidMinor: number;
  remainingMinor: number;
  closed: boolean;
  /** Captured payments only, oldest first. */
  payments: LocalPaymentRow[];
}

export type PaymentGuardCode =
  | 'PAYMENT_ADOPTED'
  | 'OVERPAYMENT'
  | 'ORDER_CLOSED'
  | 'PAYMENT_NOT_FOUND'
  | 'PAYMENT_ID_CONFLICT'
  | 'ITEM_NOT_FOUND'
  | 'ITEM_VOID_BELOW_PAID'
  | 'ALLOCATION_MISMATCH'
  | 'ALLOCATION_ITEM_INVALID'
  | 'ITEM_HAS_PAYMENT'
  | 'ALLOCATION_EXCEEDS_ITEM';

/**
 * Business-rule refusal from recordPayment/voidPayment/addItem/voidItem. The route maps it to
 * 409 (404 for PAYMENT_NOT_FOUND / ITEM_NOT_FOUND) -- it is a state conflict, not a malformed
 * request.
 */
export class PaymentGuardError extends Error {
  readonly code: PaymentGuardCode;
  readonly remainingMinor?: number;

  constructor(code: PaymentGuardCode, message: string, remainingMinor?: number) {
    super(message);
    this.name = 'PaymentGuardError';
    this.code = code;
    if (remainingMinor !== undefined) this.remainingMinor = remainingMinor;
  }
}

export interface VoidLocalPaymentInput {
  employeeId?: string;
  reason?: string;
  /**
   * The cloud-signed employee assertion the route verified. Written into the outbox event so
   * cloud-api verifies the same signed statement (employee, permissions, validity window) instead
   * of trusting the device's say-so. Required: a void without one would be refused on sync.
   */
  employeeAssertion: string;
}

export interface VoidLocalItemInput {
  employeeId?: string;
  reason?: string;
  /** See VoidLocalPaymentInput.employeeAssertion. */
  employeeAssertion: string;
  /**
   * What the acting employee may void, decided against the item's status INSIDE the write
   * transaction (a pending line can be sent between a route-level read and the write). Required:
   * a caller that forgot them must not get an unconditional void.
   *  - pending (not yet sent): orders.add_item -- whoever may add a line may take it back;
   *  - sent to the kitchen:    orders.cancel_sent_item.
   */
  mayVoidPending: boolean;
  mayVoidSent: boolean;
  /**
   * Called inside the write transaction only when this void settles the bill (the remaining lines
   * are already paid for), and answers the receipt kind to stamp on it, exactly as closingGuard does
   * for a closing payment. No choice is made here, so it never answers non_fiscal. Without it the
   * bill closes with no kind, which is how a closed bill used to carry none.
   */
  closingKind?: () => string | null;
}

/** The employee lacks the key the item's state requires; `permission` names that key. */
export class ItemVoidPermissionError extends Error {
  constructor(readonly permission: 'orders.add_item' | 'orders.cancel_sent_item') {
    super(`Item void requires ${permission}`);
    this.name = 'ItemVoidPermissionError';
  }
}

export interface RecordLocalPaymentInput {
  /** Client-generated durable id (see class doc). Generated here if the caller omits it. */
  id?: string;
  /**
   * 'cash' | 'card'. Card is accepted offline because the card terminal talks to its own
   * acquirer independently of the gateway's WAN link; the gateway only records the outcome.
   * Defaults to 'cash' when omitted.
   */
  methodType?: string;
  amountMinor: number;
  tipMinor?: number;
  currency?: string;
  reference?: string;
  employeeId?: string;
  cashSessionId?: string;
  /**
   * Split by item: what part of this payment settles which item. Sums to `amountMinor` (the tip
   * is not allocated). Omitted = a plain amount payment, as before.
   */
  allocations?: PaymentAllocationInput[];
  /**
   * Asked INSIDE the payment's transaction, after the closed/overpayment checks and before any row
   * is written, whether this payment closes the bill. It may throw to refuse the payment (nothing
   * is then recorded) or return the receipt kind the closed bill is stamped with. Omitted: no
   * stamp, as before the receipt choice existed.
   */
  closingGuard?: (closes: boolean) => string | null;
}

export interface PaymentAllocationInput {
  orderItemId: string;
  amountMinor: number;
}

export interface ItemBalance {
  /** Same name as cloud-api GET /orders/:id/item-balances. */
  orderItemId: string;
  lineTotalMinor: number;
  allocatedMinor: number;
  /** lineTotalMinor - allocatedMinor; never negative, because a payment past it is refused. */
  remainingMinor: number;
}

export interface LocalOrderWithPayment {
  order: LocalOrderRow;
  payment: LocalPaymentRow;
}

/**
 * LocalOrderService -- local-first order CREATE for the Site Gateway (first slice of the
 * offline-POS architecture; see docs/superpowers/specs/2026-08-18-offline-order-creation.md).
 *
 * Mirrors FiscalizationService/PrintQueueService's shape on purpose: a business-domain write
 * (the `local_orders` row) and an outbox row are committed in one local SQLite transaction, so
 * table service can start (and the order survives a Gateway restart) even while WAN is down --
 * the existing OutboxWorker then delivers it to cloud-api's `POST /sync/events`, where
 * SyncService creates the real `orders` row via the existing OrderService as soon as
 * connectivity returns.
 *
 * Idempotency: `id` is the client-generated UUID (produced by pos-web, see
 * apps/pos-web/src/stores/cart.ts) and is both the `local_orders` primary key AND the id
 * reused for the real cloud-api `orders` row once synced (see cloud-api's
 * SyncService.applyOrderCreatedOffline) -- a retried POST /orders with the same id is a pure
 * no-op here instead of a second local order + a second outbox event.
 *
 * As of slice 2 (see docs/superpowers/specs/2026-08-18-offline-order-creation.md §"Follow-up
 * slices"), `addItem`/`sendToKitchen` extend this same class rather than a sibling service:
 * order + its items are one aggregate, cloud-api's own `OrderService` owns both for the same
 * reason, and it avoids a second piece of wiring in main.ts for what is really one local
 * write-ahead log keyed by `local_orders.id`. Both new methods follow the exact same shape as
 * `createOrder`: idempotent-insert-then-outbox-row in one transaction, and both no-op cleanly
 * (return existing state, no duplicate outbox row) on a retried call with the same ids.
 *
 * As of slice 3 (offline payment capture — see the design doc's "Offline payment capture"
 * section), `recordPayment` extends this same class for the same reason `addItem`/
 * `sendToKitchen` did: same aggregate, same idempotent-insert-then-outbox-row shape. As of v13
 * (card + split bill), card payments are recorded too (the terminal is independent of the WAN),
 * an order may carry several payments, the captured sum may never exceed the item total, the
 * order closes when it reaches it, and a payment may be voided only before close.
 *
 * Cash shifts and catalog cache remain cloud-direct (still deferred, see the doc).
 */
/**
 * The till only distinguishes pending / sent / voided. Anything the kitchen already has
 * (in_progress, ready, served) is "sent" for the till's purposes.
 */
function localItemStatus(cloudStatus: string): 'pending' | 'sent' | 'voided' {
  if (cloudStatus === 'voided' || cloudStatus === 'cancelled') return 'voided';
  return cloudStatus === 'pending' ? 'pending' : 'sent';
}

export class LocalOrderService {
  private readonly db: Database.Database;
  private readonly logger: Logger;
  private readonly timeZone: string;
  private readonly now: () => Date;

  constructor(db: Database.Database, logger: Logger, options: LocalOrderServiceOptions = {}) {
    this.db = db;
    this.logger = logger;
    this.timeZone = options.timeZone ?? 'Europe/Belgrade';
    this.now = options.now ?? (() => new Date());
  }

  /**
   * Today's business date (YYYY-MM-DD) in the location's time zone -- the same clock cloud-api
   * uses for orders.business_date. One clock for both stamping and the stale rule (review M1):
   * a UTC date turned the day at 01:00/02:00 local time.
   */
  businessDateToday(): string {
    // en-CA formats as YYYY-MM-DD.
    return new Intl.DateTimeFormat('en-CA', {
      timeZone: this.timeZone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    }).format(this.now());
  }

  createOrder(input: CreateLocalOrderInput): LocalOrderRow {
    const id = input.id ?? randomUUID();

    const existing = this.getById(id);
    if (existing) {
      this.logger.info(
        { orderId: id },
        'Local order already exists for this id (idempotent create); returning existing row'
      );
      return existing;
    }

    const businessDate = input.businessDate ?? this.businessDateToday();
    const type = input.type ?? 'dine_in';
    const guestCount = input.guestCount ?? 1;
    const currency = input.currency ?? 'RSD';
    const localSequence = this.nextLocalSequence(input.locationId, businessDate);

    // When the till made the order, from the trusted clock and fixed now: the outbox row's own
    // created_at is the insert time in SQLite's local format (no zone, whole seconds), which the
    // cloud cannot compare with when a licence block began. Rows queued before this field existed
    // simply lack it.
    const createdAt = this.now().toISOString();

    const outboxPayload = {
      clientOrderId: id,
      createdAt,
      tenantId: input.tenantId,
      locationId: input.locationId,
      tableId: input.tableId ?? null,
      areaId: input.areaId ?? null,
      employeeId: input.employeeId ?? null,
      type,
      guestCount,
      currency,
      note: input.note ?? null,
      businessDate,
    };

    const runInTransaction = this.db.transaction(() => {
      this.db
        .prepare(
          `INSERT INTO local_orders (
             id, tenant_id, location_id, table_id, area_id, employee_id, type,
             guest_count, currency, note, business_date, local_sequence
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
        )
        .run(
          id,
          input.tenantId,
          input.locationId,
          input.tableId ?? null,
          input.areaId ?? null,
          input.employeeId ?? null,
          type,
          guestCount,
          currency,
          input.note ?? null,
          businessDate,
          localSequence
        );

      this.db
        .prepare(
          `INSERT INTO outbox (id, aggregate_type, aggregate_id, event_type, payload)
           VALUES (?, 'order', ?, 'order.created.offline', ?)`
        )
        .run(randomUUID(), id, JSON.stringify(outboxPayload));
    });

    runInTransaction();

    const created = this.getById(id);
    if (!created) throw new Error('Failed to read back local order after create');
    this.logger.info(
      { orderId: id, localSequence, locationId: input.locationId },
      'Order created locally (pending cloud sync)'
    );
    return created;
  }

  /**
   * `opts.tenantId` scopes the lookup. Callers reached from an HTTP route MUST pass the
   * authenticated device's tenant: an unscoped read returned any order in the database by id,
   * which leaked another business's order contents to anyone who could guess or observe a UUID.
   * The internal callers below (create read-back) legitimately omit it -- they already know the
   * row they just wrote.
   */
  getById(id: string, opts?: { tenantId?: string }): LocalOrderRow | null {
    const row = this.db.prepare('SELECT * FROM local_orders WHERE id = ?').get(id) as
      LocalOrderRow | undefined;
    if (!row) return null;
    if (opts?.tenantId !== undefined && row.tenant_id !== opts.tenantId) return null;
    return row;
  }

  /**
   * The table's open bills on this gateway, OLDEST first: every one the till might have to
   * charge, so none is ever hidden behind another (review R2 -- a QR bill adopted later used to
   * shadow the waiter's own bill until it was paid). This is what lets the till reopen an
   * occupied table with the WAN down -- the bills live here, not only in the cloud. Scoped to the
   * authenticated device's tenant (and location, when the device is bound to one); another
   * tenant's table id never matches.
   *
   * Ignored:
   *  - a closed bill (paid here; its last payment may simply not have synced yet -- review I1);
   *  - a stale one (the cloud reported it finished, markStale);
   *  - an abandoned one: no live (non-voided) item AND opened before today's business day (in
   *    the location's time zone) or more than 12 hours ago. Nothing ever closes such an order,
   *    so it would otherwise sit on the table forever, including next to a QR order.
   */
  findOpenOrdersForTable(
    tableId: string,
    scope: { tenantId: string; locationId?: string }
  ): LocalOrderWithItems[] {
    const cutoff = new Date(this.now().getTime() - 12 * 60 * 60 * 1000)
      .toISOString()
      .replace('T', ' ')
      .slice(0, 19);
    const params: unknown[] = [scope.tenantId, tableId, this.businessDateToday(), cutoff];
    let sql = `SELECT * FROM local_orders o
               WHERE o.tenant_id = ? AND o.table_id = ?
                 AND o.closed_at IS NULL AND o.stale_at IS NULL
                 AND (
                   EXISTS (SELECT 1 FROM local_order_items i
                           WHERE i.local_order_id = o.id AND i.status <> 'voided')
                   OR (o.business_date >= ? AND o.created_at >= ?)
                 )`;
    if (scope.locationId) {
      sql += ' AND o.location_id = ?';
      params.push(scope.locationId);
    }
    sql += ' ORDER BY o.created_at ASC, o.rowid ASC';
    const orders = this.db.prepare(sql).all(...params) as LocalOrderRow[];
    return orders.map((order) => ({ order, items: this.getItems(order.id) }));
  }

  /**
   * The cloud reported this bill finished (closed / voided / cancelled) while the local copy is
   * still open -- e.g. cancelled by a manager in the back office. It is never offered for the
   * table again (ruling R-C); the row and its outbox history stay for audit.
   *
   * Its still-undelivered events (items, payments taken here) could only ever be refused by the
   * cloud now, so they are dead-lettered at once with a reason an operator reads in the outbox
   * dead-letter list (review N8): money in them has to be reconciled by a person, not retried.
   * One transaction, so a stale bill never keeps live events.
   */
  markStale(orderId: string): void {
    const nowIso = this.now().toISOString();
    const deadLettered = this.db.transaction(() => {
      this.db
        .prepare(
          `UPDATE local_orders SET stale_at = datetime('now') WHERE id = ? AND stale_at IS NULL`
        )
        .run(orderId);
      return this.db
        .prepare(
          `UPDATE outbox SET last_error = ?, dead_lettered_at = ?, ${CLEAR_EMPLOYEE_ASSERTION_SQL}
           WHERE aggregate_type = 'order' AND aggregate_id = ?
             AND processed_at IS NULL AND dead_lettered_at IS NULL`
        )
        .run(STALE_DEAD_LETTER_REASON, nowIso, orderId).changes;
    })();
    this.logger.warn(
      { orderId, deadLettered },
      'Local order is finished in the cloud; marked stale, undelivered events dead-lettered'
    );
  }

  /** Whether the cloud has this order: adopted from it, or its create event was delivered. */
  isKnownToCloud(orderId: string): boolean {
    const order = this.getById(orderId);
    if (!order) return false;
    if (order.adopted_at) return true;
    return !!this.db
      .prepare(
        `SELECT 1 FROM outbox WHERE aggregate_type = 'order' AND aggregate_id = ?
           AND event_type = 'order.created.offline' AND processed_at IS NOT NULL LIMIT 1`
      )
      .get(orderId);
  }

  /** Whether the cloud state of an order means "no longer collectable". */
  static isFinishedInCloud(status: string): boolean {
    return FINISHED_STATUSES.has(status);
  }

  /**
   * The bill this gateway already holds under `orderId`, if any -- checked BEFORE asking the
   * cloud, so a retried adopt (or a second till) never overwrites local work with a snapshot.
   * Another tenant's or another location's order is indistinguishable from none (404, review
   * M2); a bill already paid here is not handed back as if open (ORDER_CLOSED_LOCALLY, review I1).
   */
  findExistingForAdopt(
    orderId: string,
    scope: { tenantId: string; locationId: string }
  ): LocalOrderWithItems | null {
    const existing = this.getById(orderId);
    if (!existing) return null;
    if (existing.tenant_id !== scope.tenantId || existing.location_id !== scope.locationId) {
      throw new AdoptRefusedError(404, 'NOT_FOUND', 'Porudžbina nije pronađena');
    }
    if (existing.closed_at) {
      throw new AdoptRefusedError(409, 'ORDER_CLOSED_LOCALLY', 'Račun je već naplaćen na kasi');
    }
    return { order: existing, items: this.getItems(orderId) };
  }

  /**
   * Mirrors a bill that was opened in the cloud (a QR guest order), from the snapshot THIS
   * gateway fetched over its own device channel (ruling R-A; nothing here comes from the till).
   * Add, send, void and pay then follow the normal local-first path, and with the WAN down the
   * table still reopens from here.
   *
   * The snapshot is checked before anything is written (review C1): it must be this location's
   * order at this table, still collectable, its lines must each be quantity × (price + modifiers)
   * and add up to the order total (an order-level discount or tip cannot be mirrored line by line,
   * so such a bill is refused rather than charged wrong), held payments must be known tenders and
   * not exceed the total.
   *
   * Writes NO outbox event: the order, its items and its payments exist in the cloud already;
   * replaying them would double them on sync. Only what the till does afterwards is synced.
   */
  adoptFromCloud(
    snapshot: CloudOrderSnapshot,
    scope: { tenantId: string; locationId: string; tableId?: string }
  ): LocalOrderWithItems {
    this.validateSnapshot(snapshot, scope);
    const businessDate = snapshot.businessDate ?? this.businessDateToday();

    this.db.transaction(() => {
      // Id collisions, tenant-scoped (review M3): an id under another tenant must not be
      // confirmed to exist, so it reads as "not found" exactly like a foreign order.
      const itemOwner = this.db.prepare(
        `SELECT o.tenant_id FROM local_order_items i
           JOIN local_orders o ON o.id = i.local_order_id WHERE i.id = ?`
      );
      const paymentOwner = this.db.prepare('SELECT tenant_id FROM local_payments WHERE id = ?');
      const owners = [
        ...snapshot.items.map((i) => itemOwner.get(i.id) as { tenant_id: string } | undefined),
        ...snapshot.payments.map(
          (p) => paymentOwner.get(p.id) as { tenant_id: string } | undefined
        ),
      ].filter((o): o is { tenant_id: string } => !!o);
      if (owners.some((o) => o.tenant_id !== scope.tenantId)) {
        throw new AdoptRefusedError(404, 'NOT_FOUND', 'Porudžbina nije pronađena');
      }
      if (owners.length > 0) {
        throw new AdoptRefusedError(
          409,
          'ADOPT_REFUSED',
          'Stavka ili uplata ove porudžbine već pripada drugom računu'
        );
      }

      this.db
        .prepare(
          `INSERT INTO local_orders (
             id, tenant_id, location_id, table_id, area_id, type, currency, business_date,
             local_sequence, adopted_at
           ) VALUES (?, ?, ?, ?, ?, 'dine_in', ?, ?, ?, datetime('now'))`
        )
        .run(
          snapshot.id,
          scope.tenantId,
          scope.locationId,
          snapshot.tableId,
          snapshot.areaId,
          snapshot.currency,
          businessDate,
          this.nextLocalSequence(scope.locationId, businessDate)
        );

      // Payments the guest already made in the cloud are mirrored as real rows (adopted = 1), so
      // the closing fiscal receipt lists every tender and they sum to the total, and the
      // overpayment guard sees the true remainder. No outbox row: the cloud already has them.
      const insertPayment = this.db.prepare(
        `INSERT INTO local_payments (
           id, local_order_id, tenant_id, location_id, method_type, amount_minor, tip_minor,
           currency, reference, status, adopted
         ) VALUES (?, ?, ?, ?, ?, ?, 0, ?, NULL, 'captured', 1)`
      );
      const insertAllocation = this.db.prepare(
        `INSERT INTO local_payment_allocations (id, payment_id, local_order_id, order_item_id, amount_minor)
         VALUES (?, ?, ?, ?, ?)`
      );
      const adoptedItemIds = new Set(snapshot.items.map((i) => i.id));
      for (const payment of snapshot.payments) {
        insertPayment.run(
          payment.id,
          snapshot.id,
          scope.tenantId,
          scope.locationId,
          payment.methodType,
          payment.amountMinor,
          snapshot.currency
        );
      }

      const insertItem = this.db.prepare(
        `INSERT INTO local_order_items (
           id, local_order_id, product_id, product_name, quantity, unit_price_minor,
           line_total_minor, status, modifiers_json, note
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      );
      for (const item of snapshot.items) {
        const modifiers = item.modifiers.map((m) => ({
          modifierId: m.modifierId ?? '',
          name: m.name,
          priceDeltaMinor: m.priceDeltaMinor,
          quantity: m.quantity,
        }));
        insertItem.run(
          item.id,
          snapshot.id,
          item.productId,
          item.productName,
          item.quantity,
          item.unitPriceMinor,
          item.lineTotalMinor,
          localItemStatus(item.status),
          JSON.stringify(modifiers),
          item.note
        );
      }

      // After the items (the allocation rows reference them). Paid lines taken in the cloud stay
      // paid here, so the till cannot charge them twice.
      for (const payment of snapshot.payments) {
        for (const a of payment.allocations ?? []) {
          if (!adoptedItemIds.has(a.orderItemId)) continue;
          insertAllocation.run(randomUUID(), payment.id, snapshot.id, a.orderItemId, a.amountMinor);
        }
      }
    })();

    this.logger.info(
      { orderId: snapshot.id, itemCount: snapshot.items.length },
      'Cloud order adopted locally (no outbox events: it already exists in the cloud)'
    );
    return { order: this.getById(snapshot.id)!, items: this.getItems(snapshot.id) };
  }

  /** Public so the route can validate BEFORE claiming in the cloud (review N1). */
  validateSnapshot(s: CloudOrderSnapshot, scope: { locationId: string; tableId?: string }): void {
    const refuse = (message: string): never => {
      throw new AdoptRefusedError(409, 'ADOPT_REFUSED', message);
    };
    const isInt = (n: unknown, min: number) => Number.isInteger(n) && (n as number) >= min;

    if (s.locationId !== scope.locationId) refuse('Porudžbina pripada drugoj lokaciji');
    if (scope.tableId && s.tableId !== scope.tableId) refuse('Porudžbina pripada drugom stolu');
    if (!ADOPTABLE_STATUSES.has(s.status)) refuse('Porudžbina više nije otvorena');

    let liveTotal = 0;
    for (const item of s.items) {
      // One message per guard, so each is provable on its own (review N4).
      if (!isInt(item.quantity, 1)) refuse('Neispravna količina stavke');
      if (!isInt(item.unitPriceMinor, 0)) refuse('Neispravna cena stavke');
      let unit = item.unitPriceMinor;
      for (const m of item.modifiers) {
        if (!Number.isInteger(m.priceDeltaMinor) || !isInt(m.quantity, 1)) {
          refuse('Neispravan modifikator stavke');
        }
        unit += m.priceDeltaMinor * m.quantity;
      }
      if (unit < 0) refuse('Cena stavke sa modifikatorima je negativna');
      if (item.lineTotalMinor !== item.quantity * unit) {
        refuse('Iznos stavke ne odgovara ceni — naplatite račun na serveru');
      }
      if (localItemStatus(item.status) !== 'voided') liveTotal += item.lineTotalMinor;
    }
    if (liveTotal !== s.totalMinor) {
      refuse('Ukupan iznos se ne poklapa sa stavkama (popust ili napojnica na računu)');
    }

    let held = 0;
    for (const p of s.payments) {
      if (!KNOWN_PAYMENT_METHODS.has(p.methodType)) refuse('Nepoznat način plaćanja');
      if (!isInt(p.amountMinor, 1)) refuse('Neispravan iznos uplate');
      held += p.amountMinor;
      const seen = new Set<string>();
      for (const a of p.allocations ?? []) {
        if (
          !isInt(a.amountMinor, 1) ||
          typeof a.orderItemId !== 'string' ||
          seen.has(a.orderItemId)
        ) {
          refuse('Neispravna raspodela uplate po stavkama');
        }
        seen.add(a.orderItemId);
      }
    }
    if (held > s.totalMinor) refuse('Uplaćeno je više od iznosa računa');
  }

  /**
   * True once this order's `order.created.offline` outbox event has been delivered to
   * cloud-api (i.e. a real `orders` row now exists there too). Derived from the outbox table
   * rather than a stored column — see schema.sql's comment on local_orders for why.
   */
  isSynced(id: string): boolean {
    // An adopted order came FROM the cloud: it exists there by definition, with no create event.
    if (this.getById(id)?.adopted_at) return true;
    const row = this.db
      .prepare(
        `SELECT processed_at FROM outbox
         WHERE aggregate_type = 'order' AND aggregate_id = ?
         ORDER BY created_at DESC LIMIT 1`
      )
      .get(id) as { processed_at: string | null } | undefined;
    return !!row?.processed_at;
  }

  /**
   * Adds an item to a (possibly still-unsynced) local order. Mirrors `createOrder`'s shape:
   * one transaction writes the `local_order_items` row and the `order.item_added.offline`
   * outbox row together, so table service can keep going while WAN is down and the write
   * survives a Gateway restart.
   *
   * Idempotency: `id` is the client-generated UUID that becomes the real cloud-api
   * `order_items.id` once synced (see cloud-api's SyncService.applyOrderItemAddedOffline and
   * OrderService.addItem's optional `id`) — a retried POST with the same id is a no-op here,
   * same as `createOrder`.
   *
   * Returns `null` if `orderId` does not refer to a known local order (the route maps this to
   * a 404 — see order-routes.ts).
   */
  addItem(orderId: string, input: AddLocalOrderItemInput): LocalOrderWithItems | null {
    const order = this.getById(orderId);
    if (!order) return null;

    const id = input.id ?? randomUUID();
    const existingItem = this.getItemById(id);
    if (existingItem) {
      this.logger.info(
        { orderId, itemId: id },
        'Local order item already exists for this id (idempotent add); returning existing state'
      );
      return { order, items: this.getItems(orderId) };
    }
    // Ruling R2: a paid bill is final -- adding to it would silently reopen a closed total.
    if (order.closed_at) {
      throw new PaymentGuardError('ORDER_CLOSED', 'Račun je plaćen');
    }

    const modifiers = input.modifiers ?? [];
    const note = input.note?.trim() ? input.note.trim() : null;
    // Same formula as cloud-api's calculateOrderItemTotals (minus tax/discount, which the till
    // never sends): the total the cashier sees offline must equal what the cloud computes.
    const modifierDeltaMinor = modifiers.reduce(
      (sum, m) => sum + m.priceDeltaMinor * m.quantity,
      0
    );
    const lineTotalMinor = input.quantity * (input.unitPriceMinor + modifierDeltaMinor);
    const outboxPayload = {
      clientOrderId: orderId,
      clientItemId: id,
      productId: input.productId ?? null,
      productName: input.productName,
      quantity: input.quantity,
      unitPriceMinor: input.unitPriceMinor,
      kitchenStation: input.kitchenStation ?? null,
      employeeId: input.employeeId ?? null,
      modifiers,
      note,
    };

    const runInTransaction = this.db.transaction(() => {
      this.db
        .prepare(
          `INSERT INTO local_order_items (
             id, local_order_id, product_id, product_name, quantity, unit_price_minor,
             line_total_minor, status, kitchen_station, employee_id, modifiers_json, note
           ) VALUES (?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?, ?, ?)`
        )
        .run(
          id,
          orderId,
          input.productId ?? null,
          input.productName,
          input.quantity,
          input.unitPriceMinor,
          lineTotalMinor,
          input.kitchenStation ?? null,
          input.employeeId ?? null,
          JSON.stringify(modifiers),
          note
        );

      this.db
        .prepare(
          `INSERT INTO outbox (id, aggregate_type, aggregate_id, event_type, payload)
           VALUES (?, 'order', ?, 'order.item_added.offline', ?)`
        )
        .run(randomUUID(), orderId, JSON.stringify(outboxPayload));

      this.db
        .prepare(`UPDATE local_orders SET updated_at = datetime('now') WHERE id = ?`)
        .run(orderId);
    });

    runInTransaction();

    this.logger.info({ orderId, itemId: id }, 'Item added to local order (pending cloud sync)');
    return { order: this.getById(orderId)!, items: this.getItems(orderId) };
  }

  /**
   * Removes an item from a still-open bill: the row stays for audit with status 'voided' (every
   * total below filters it out) and an `order.item_voided.offline` outbox event carries the void
   * to cloud-api, which applies it through OrderService.voidItem.
   *
   * This has to happen HERE, not on the cloud only. The gateway's own item total is the figure
   * every payment is guarded against and the fiscal receipt is issued for; an item voided on the
   * cloud alone stayed in that total, so the guest was charged for a line the POS no longer
   * showed and the receipt's item lines no longer added up to its total (final review C1).
   *
   * Refusals, all checked inside the transaction that writes:
   *  - ORDER_CLOSED: a paid bill is final (same rule as addItem, ruling R2);
   *  - ITEM_VOID_BELOW_PAID: the void would leave more captured than the bill is worth. That
   *    money has to be given back first (void a payment), never silently kept as an overpayment.
   * A void that drops the total to exactly what was already paid closes the order, the same way
   * cloud-api's closeOrderIfFullyPaid does after an item void.
   *
   * Voiding an already-voided item returns current state and writes nothing, so a retried
   * request emits no second outbox event. Returns null for an unknown order.
   */
  voidItem(
    orderId: string,
    itemId: string,
    input: VoidLocalItemInput
  ): (LocalOrderWithItems & { summary: LocalPaymentSummary }) | null {
    const order = this.getById(orderId);
    if (!order) return null;

    const item = this.getItemById(itemId);
    if (!item || item.local_order_id !== orderId) {
      throw new PaymentGuardError('ITEM_NOT_FOUND', 'Stavka nije pronađena');
    }

    const reason = input.reason?.trim() ? input.reason.trim() : null;

    this.db.transaction(() => {
      const summary = this.getPaymentSummary(orderId)!;
      const current = this.getItemById(itemId)!;
      if (current.status === 'voided') return; // retried request: nothing more to write
      if (summary.closed) {
        throw new PaymentGuardError('ORDER_CLOSED', 'Račun je plaćen');
      }
      // Permission by the status read in THIS transaction (better-sqlite3 transactions are
      // serialised, so it cannot change before the UPDATE below).
      // Anything but an explicitly pending line counts as sent (fail closed if a status is added).
      const wasSent = current.status !== 'pending';
      if (wasSent && !input.mayVoidSent) {
        throw new ItemVoidPermissionError('orders.cancel_sent_item');
      }
      if (!wasSent && !input.mayVoidPending) {
        throw new ItemVoidPermissionError('orders.add_item');
      }
      // wasSent travels with the event so the cloud re-checks the key that applied HERE, at void
      // time, rather than guessing from whatever its own copy of the item says when it syncs.
      const outboxPayload = {
        clientOrderId: orderId,
        clientItemId: itemId,
        tenantId: order.tenant_id,
        locationId: order.location_id,
        employeeId: input.employeeId ?? null,
        reason,
        wasSent,
        employeeAssertion: input.employeeAssertion,
      };
      // Cloud rejects order.item_voided.offline for an item with a captured allocation
      // (item_paid_on_cloud, dead-letter), so the gateway must never emit it. Voided payments
      // do not count (getAllocatedMinor only sums captured ones).
      if (this.getAllocatedMinor(itemId) > 0) {
        throw new PaymentGuardError(
          'ITEM_HAS_PAYMENT',
          'Stavka ima naplaćenu uplatu — prvo stornirajte uplatu'
        );
      }
      const newTotal = summary.totalMinor - current.line_total_minor;
      if (summary.paidMinor > newTotal) {
        throw new PaymentGuardError(
          'ITEM_VOID_BELOW_PAID',
          'Stavka je već plaćena — prvo stornirajte uplatu'
        );
      }

      // Conditional UPDATE is the claim: only the call that flips the row writes the event.
      const changed = this.db
        .prepare(
          `UPDATE local_order_items SET status = 'voided', updated_at = datetime('now')
           WHERE id = ? AND local_order_id = ? AND status <> 'voided'`
        )
        .run(itemId, orderId).changes;
      if (changed === 0) return;

      // The kitchen's row follows the till: a dish already sent must not just vanish from the
      // board (a cook may be mid-way through it), it stays struck through as cancelled. 'local' =
      // cancelled here, with the cloud possibly unreachable. A row already finished by the cloud
      // (cancelled) is left alone, and an item never sent has no kitchen row at all.
      const nowIso = this.now().toISOString();
      const kitchen = this.db
        .prepare(
          `UPDATE local_kds_items
           SET status = 'cancelled', cancelled_at = ?, cancelled_by = 'local',
               local_revision = local_revision + 1, updated_at = ?
           WHERE tenant_id = ? AND item_id = ? AND local_order_id = ?
             AND status IN ('queued', 'preparing', 'ready')`
        )
        .run(nowIso, nowIso, order.tenant_id, itemId, orderId);
      // A sent item with no kitchen row at all is one the kitchen sees only through the cloud's
      // board copy (an adopted cloud or QR order): its sendToKitchen never ran here. Without a row
      // the dish would just disappear, so it gets one, already cancelled. Everything the row needs
      // comes from that copy, because adoption keeps none of it (no station, 'served' folded into
      // 'sent', no times): the station, when it was sent, and when it was ready (a dish ready long
      // ago has left the board and must stay off it). No copy = no screen ever showed the dish to
      // this gateway, so there is nothing to cancel. INSERT OR IGNORE: an existing row stays.
      if (kitchen.changes === 0 && wasSent) {
        const copy = findMirrorItem(
          this.db,
          { tenantId: order.tenant_id, locationId: order.location_id },
          itemId
        );
        if (copy) {
          // The copy can still say "sent" for a dish this kitchen finished offline (the tap lives
          // only in kds_bump_log, never in the copy), and a cancelled row with no ready time would
          // be held on the board for 12 h. The log says when it really became ready. Only a tap the
          // cloud has not taken yet counts: one it has taken is in the cloud's own copy, and may have
          // been undone there since (a recall is made at the cloud and never logged here).
          const bumpedReady = this.db
            .prepare(
              `SELECT MAX(occurred_at) AS at FROM kds_bump_log
               WHERE tenant_id = ? AND location_id = ? AND item_id = ? AND to_status = 'ready'
                 AND (sync_result IS NULL OR sync_result LIKE 'held:%')`
            )
            .get(order.tenant_id, order.location_id, itemId) as { at: string | null };
          this.db
            .prepare(
              `INSERT OR IGNORE INTO local_kds_items
                 (tenant_id, item_id, location_id, local_order_id, station_id, status,
                  local_revision, pending_sync, sent_at, ready_at, cancelled_at, cancelled_by,
                  updated_at)
               VALUES (?, ?, ?, ?, ?, 'cancelled', 1, 0, ?, ?, ?, 'local', ?)`
            )
            .run(
              order.tenant_id,
              itemId,
              order.location_id,
              orderId,
              copy.station ?? current.kitchen_station ?? null,
              copy.sentAt,
              copy.status === 'ready' ? (copy.readyAt ?? copy.sentAt) : bumpedReady.at,
              nowIso,
              nowIso
            );
        }
      }

      // Same rule as cloud-api's close claim: paid covers the total, or the total is 0 (comped)
      // and a live item is still on the bill. An emptied bill (no live item) is never "settled".
      // Decided BEFORE the outbox row so the event can carry the kind the bill closes with.
      const hasLiveItem = !!this.db
        .prepare(
          `SELECT 1 FROM local_order_items WHERE local_order_id = ? AND status <> 'voided' LIMIT 1`
        )
        .get(orderId);
      const settledWithoutPayment = summary.paidMinor === 0 && newTotal === 0 && hasLiveItem;
      const closesBill =
        (summary.paidMinor > 0 && summary.paidMinor === newTotal) || settledWithoutPayment;
      const closingKind = closesBill && input.closingKind ? input.closingKind() : null;

      this.db
        .prepare(
          `INSERT INTO outbox (id, aggregate_type, aggregate_id, event_type, payload)
           VALUES (?, 'order', ?, 'order.item_voided.offline', ?)`
        )
        .run(
          randomUUID(),
          orderId,
          // receiptKind only when this void closes the bill; the cloud ignores a field it does not
          // know (older clouds), so the event stays valid for any of them.
          JSON.stringify(
            closingKind ? { ...outboxPayload, receiptKind: closingKind } : outboxPayload
          )
        );

      this.db
        .prepare(`UPDATE local_orders SET updated_at = datetime('now') WHERE id = ?`)
        .run(orderId);

      if (closesBill) {
        this.db
          .prepare(
            `UPDATE local_orders SET closed_at = datetime('now'), receipt_kind = ?
              WHERE id = ? AND closed_at IS NULL`
          )
          .run(closingKind, orderId);
      }
    })();

    this.logger.info({ orderId, itemId }, 'Item voided locally (pending cloud sync)');
    return {
      order: this.getById(orderId)!,
      items: this.getItems(orderId),
      summary: this.getPaymentSummary(orderId)!,
    };
  }

  /**
   * Marks all currently-pending local items on `orderId` as sent (mirrors cart.ts's own
   * `items.filter(i => i.status === 'pending')` gate — see apps/pos-web/src/stores/cart.ts).
   * Same one-transaction local-write-plus-outbox-row shape as `createOrder`/`addItem`.
   *
   * A call with nothing pending (already sent, or no items yet) is a clean no-op: no outbox
   * row is written, current state is returned unchanged. This makes the method safe to call
   * repeatedly, which matters because it is also how a retried/duplicated client request
   * behaves — no double 'order.sent_to_kitchen.offline' events for the same round.
   *
   * Returns `null` if `orderId` does not refer to a known local order (404 at the route).
   */
  sendToKitchen(
    orderId: string,
    input: SendLocalOrderToKitchenInput = {}
  ): LocalOrderWithItems | null {
    const order = this.getById(orderId);
    if (!order) return null;

    const allItems = this.getItems(orderId);
    const pending = allItems.filter((item) => item.status === 'pending');
    if (pending.length === 0) {
      return { order, items: allItems };
    }

    const itemIds = pending.map((item) => item.id);
    const outboxPayload = {
      clientOrderId: orderId,
      itemIds,
      employeeId: input.employeeId ?? null,
    };

    const runInTransaction = this.db.transaction(() => {
      const updateStmt = this.db.prepare(
        `UPDATE local_order_items SET status = 'sent', updated_at = datetime('now')
         WHERE id = ? AND local_order_id = ?`
      );
      for (const itemId of itemIds) {
        updateStmt.run(itemId, orderId);
      }

      // The kitchen's own row for each item, in the same transaction as the send: an item that is
      // "sent" always has a state the local board can show and a bump can move (local KDS plan).
      seedKdsItems(
        this.db,
        pending.map((item) => ({
          itemId: item.id,
          tenantId: order.tenant_id,
          locationId: order.location_id,
          localOrderId: orderId,
          stationId: item.kitchen_station,
        })),
        this.now().toISOString()
      );

      this.db
        .prepare(
          `INSERT INTO outbox (id, aggregate_type, aggregate_id, event_type, payload)
           VALUES (?, 'order', ?, 'order.sent_to_kitchen.offline', ?)`
        )
        .run(randomUUID(), orderId, JSON.stringify(outboxPayload));

      this.db
        .prepare(`UPDATE local_orders SET updated_at = datetime('now') WHERE id = ?`)
        .run(orderId);
    });

    runInTransaction();

    this.logger.info(
      { orderId, itemCount: itemIds.length },
      'Items sent to kitchen locally (pending cloud sync)'
    );
    return { order: this.getById(orderId)!, items: this.getItems(orderId) };
  }

  /**
   * Records a cash payment against a (possibly still-unsynced) local order. Mirrors
   * `createOrder`/`addItem`'s shape exactly: one transaction writes the `local_payments` row
   * and the `order.payment_recorded.offline` outbox row together, so a cashier can close a
   * cash sale while WAN is down and the write survives a Gateway restart.
   *
   * `tenantId`/`locationId` are read from the parent local order row rather than the caller --
   * the Gateway already knows them from `createOrder`, so there's no need to trust (or
   * validate) a second copy from the POS on every payment.
   *
   * Idempotency: `id` is the client-generated UUID that becomes the real cloud-api
   * `payments.id` once synced (see cloud-api's SyncService.applyOrderPaymentRecordedOffline and
   * PaymentService.capturePayment's optional `id`) -- a retried POST with the same id is a
   * no-op here, same as `addItem`.
   *
   * Returns `null` if `orderId` does not refer to a known local order (the route maps this to
   * a 404). Throws PaymentGuardError ORDER_CLOSED / OVERPAYMENT (409 at the route). The
   * idempotent replay check runs FIRST, so a retried POST of the payment that closed the order
   * still returns that payment instead of a spurious ORDER_CLOSED.
   */
  recordPayment(
    orderId: string,
    input: RecordLocalPaymentInput
  ): (LocalOrderWithPayment & { summary: LocalPaymentSummary }) | null {
    const order = this.getById(orderId);
    if (!order) return null;

    const id = input.id ?? randomUUID();
    const existingPayment = this.getPaymentById(id);
    if (existingPayment) {
      // A replay is only a replay on the SAME order. An id already used on another order (maybe
      // another tenant's) must not echo that payment back -- refuse without revealing it.
      if (existingPayment.local_order_id !== orderId) {
        throw new PaymentGuardError(
          'PAYMENT_ID_CONFLICT',
          'Identifikator plaćanja je već iskorišćen'
        );
      }
      // Same id, different content is a conflict, not a replay: echoing the old payment as 201
      // would tell the till its new split was recorded when it was not.
      const wantKey = (list: PaymentAllocationInput[]) =>
        list
          .map((a) => a.orderItemId + ':' + a.amountMinor)
          .sort()
          .join('|');
      if (
        existingPayment.amount_minor !== input.amountMinor ||
        existingPayment.tip_minor !== (input.tipMinor ?? 0) ||
        existingPayment.method_type !== (input.methodType ?? 'cash') ||
        wantKey(this.getAllocations(id)) !== wantKey(input.allocations ?? [])
      ) {
        throw new PaymentGuardError(
          'PAYMENT_ID_CONFLICT',
          'Identifikator plaćanja je već iskorišćen za drugu uplatu'
        );
      }
      this.logger.info(
        { orderId, paymentId: id },
        'Local payment already exists for this id (idempotent record); returning existing state'
      );
      return { order, payment: existingPayment, summary: this.getPaymentSummary(orderId)! };
    }

    const methodType = input.methodType ?? 'cash';
    const tipMinor = input.tipMinor ?? 0;
    const currency = input.currency ?? order.currency;
    const allocations = input.allocations ?? [];
    // Shape checks need no database; the checks that read item state run in the transaction.
    if (allocations.length) {
      const seen = new Set<string>();
      let sum = 0;
      for (const a of allocations) {
        if (!Number.isInteger(a.amountMinor) || a.amountMinor <= 0 || seen.has(a.orderItemId)) {
          throw new PaymentGuardError('ALLOCATION_MISMATCH', 'Raspodela po stavkama nije ispravna');
        }
        seen.add(a.orderItemId);
        sum += a.amountMinor;
      }
      if (sum !== input.amountMinor) {
        throw new PaymentGuardError(
          'ALLOCATION_MISMATCH',
          'Zbir raspodele po stavkama mora biti jednak iznosu uplate'
        );
      }
    }

    const outboxPayload = {
      clientOrderId: orderId,
      clientPaymentId: id,
      tenantId: order.tenant_id,
      locationId: order.location_id,
      methodType,
      amountMinor: input.amountMinor,
      tipMinor,
      currency,
      reference: input.reference ?? null,
      employeeId: input.employeeId ?? null,
      cashSessionId: input.cashSessionId ?? null,
      // Only when present: the cloud falls back to one whole-amount allocation without it.
      ...(allocations.length ? { allocations } : {}),
    };

    const runInTransaction = this.db.transaction(() => {
      // Guards evaluated inside the same transaction as the insert, so the remainder they check
      // is the one the write lands against.
      const summary = this.getPaymentSummary(orderId)!;
      // Per-item remaining as the cloud computes it, read BEFORE this payment is inserted.
      const itemRemaining = new Map(
        this.getItemBalances(orderId).map((b) => [b.orderItemId, b.remainingMinor] as const)
      );
      if (summary.closed) {
        throw new PaymentGuardError('ORDER_CLOSED', 'Račun je plaćen');
      }
      if (input.amountMinor > summary.remainingMinor) {
        throw new PaymentGuardError(
          'OVERPAYMENT',
          'Iznos premašuje preostali dug',
          summary.remainingMinor
        );
      }
      const closesBill = summary.paidMinor + input.amountMinor === summary.totalMinor;
      const receiptKind = input.closingGuard ? input.closingGuard(closesBill) : null;

      this.db
        .prepare(
          `INSERT INTO local_payments (
             id, local_order_id, tenant_id, location_id, method_type, amount_minor,
             tip_minor, currency, reference, employee_id, cash_session_id
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
        )
        .run(
          id,
          orderId,
          order.tenant_id,
          order.location_id,
          methodType,
          input.amountMinor,
          tipMinor,
          currency,
          input.reference ?? null,
          input.employeeId ?? null,
          input.cashSessionId ?? null
        );

      const insertAllocation = this.db.prepare(
        `INSERT INTO local_payment_allocations (id, payment_id, local_order_id, order_item_id, amount_minor)
         VALUES (?, ?, ?, ?, ?)`
      );
      for (const a of allocations) {
        // Read in this transaction: item status and what other live payments already took.
        const item = this.getItemById(a.orderItemId);
        if (!item || item.local_order_id !== orderId || item.status === 'voided') {
          throw new PaymentGuardError('ALLOCATION_ITEM_INVALID', 'Stavka nije na ovom računu');
        }
        // Per-item ceiling, same as the cloud's remaining per line: what other captured payments
        // already took plus this share may not pass the line total. The check and the insert are
        // in one SQLite transaction, so two tills cannot both take the last minor unit.
        if (a.amountMinor > (itemRemaining.get(a.orderItemId) ?? 0)) {
          throw new PaymentGuardError(
            'ALLOCATION_EXCEEDS_ITEM',
            'Iznos prelazi preostalo za stavku',
            itemRemaining.get(a.orderItemId) ?? 0
          );
        }
        insertAllocation.run(randomUUID(), id, orderId, a.orderItemId, a.amountMinor);
      }

      this.db
        .prepare(
          `INSERT INTO outbox (id, aggregate_type, aggregate_id, event_type, payload)
           VALUES (?, 'order', ?, 'order.payment_recorded.offline', ?)`
        )
        .run(
          randomUUID(),
          orderId,
          // receiptKind rides only on the payment that closes the bill: that is when the kind is
          // decided, and the cloud reads the whole bill's kind from it. Earlier part-payments of a
          // training or non-fiscal bill are ordinary payments until that closing event arrives.
          JSON.stringify(receiptKind ? { ...outboxPayload, receiptKind } : outboxPayload)
        );

      this.db
        .prepare(`UPDATE local_orders SET updated_at = datetime('now') WHERE id = ?`)
        .run(orderId);

      if (closesBill) {
        this.db
          .prepare(
            `UPDATE local_orders SET closed_at = datetime('now'), receipt_kind = ?
              WHERE id = ? AND closed_at IS NULL`
          )
          .run(receiptKind, orderId);
      }
    });

    runInTransaction();

    const payment = this.getPaymentById(id);
    if (!payment) throw new Error('Failed to read back local payment after record');
    this.logger.info(
      { orderId, paymentId: id, amountMinor: input.amountMinor },
      'Payment recorded locally (pending cloud sync)'
    );
    return {
      order: this.getById(orderId)!,
      payment,
      summary: this.getPaymentSummary(orderId)!,
    };
  }

  /**
   * Voids a captured payment on a not-yet-closed order (split-bill correction). Returns null for
   * an unknown order; throws PAYMENT_NOT_FOUND for a payment not on this order and ORDER_CLOSED
   * once the bill is closed. Voiding an already-voided payment returns current state and writes
   * nothing, so a retried request emits no second outbox event.
   */
  voidPayment(
    orderId: string,
    paymentId: string,
    input: VoidLocalPaymentInput
  ): { payment: LocalPaymentRow; summary: LocalPaymentSummary } | null {
    const order = this.getById(orderId);
    if (!order) return null;

    const existing = this.getPaymentById(paymentId);
    if (!existing || existing.local_order_id !== orderId) {
      throw new PaymentGuardError('PAYMENT_NOT_FOUND', 'Plaćanje nije pronađeno');
    }
    if (existing.status === 'voided') {
      return { payment: existing, summary: this.getPaymentSummary(orderId)! };
    }

    const reason = input.reason?.trim() ? input.reason.trim() : null;
    const outboxPayload = {
      clientOrderId: orderId,
      clientPaymentId: paymentId,
      tenantId: order.tenant_id,
      locationId: order.location_id,
      employeeId: input.employeeId ?? null,
      reason,
      employeeAssertion: input.employeeAssertion,
    };

    this.db.transaction(() => {
      // Conditional UPDATE is the claim: only the call that flips captured -> voided on this
      // order, while the order is still open, writes the outbox row.
      const changed = this.db
        .prepare(
          `UPDATE local_payments SET status = 'voided', voided_at = datetime('now'), void_reason = ?
           WHERE id = ? AND local_order_id = ? AND status = 'captured' AND adopted = 0
             AND EXISTS (SELECT 1 FROM local_orders WHERE id = ? AND closed_at IS NULL)`
        )
        .run(reason, paymentId, orderId, orderId).changes;
      if (changed === 0) {
        // `adopted = 0` in the claim is THE guard: a payment taken in the cloud before the till
        // adopted the bill (QR guest, online) is refunded there, and a local void would have no
        // event to carry it anywhere. This only explains the refusal.
        if (this.getPaymentById(paymentId)?.adopted) {
          throw new PaymentGuardError(
            'PAYMENT_ADOPTED',
            'Uplata je izvršena preko QR menija — storno se radi na serveru'
          );
        }
        const current = this.getById(orderId)!;
        if (current.closed_at) {
          throw new PaymentGuardError('ORDER_CLOSED', 'Račun je plaćen');
        }
        return; // already voided by a concurrent call: nothing more to write
      }

      this.db
        .prepare(
          `INSERT INTO outbox (id, aggregate_type, aggregate_id, event_type, payload)
           VALUES (?, 'order', ?, 'order.payment_voided.offline', ?)`
        )
        .run(randomUUID(), orderId, JSON.stringify(outboxPayload));

      this.db
        .prepare(`UPDATE local_orders SET updated_at = datetime('now') WHERE id = ?`)
        .run(orderId);
    })();

    this.logger.info({ orderId, paymentId }, 'Payment voided locally (pending cloud sync)');
    return { payment: this.getPaymentById(paymentId)!, summary: this.getPaymentSummary(orderId)! };
  }

  /**
   * Totals for split-bill UIs, and the figure every payment guard and the close compare against.
   * Voided items are excluded: a removed line is not part of the bill (see voidItem). Null for
   * an unknown order.
   */
  getPaymentSummary(orderId: string): LocalPaymentSummary | null {
    const order = this.getById(orderId);
    if (!order) return null;
    const { total } = this.db
      .prepare(
        `SELECT COALESCE(SUM(line_total_minor), 0) AS total FROM local_order_items
         WHERE local_order_id = ? AND status <> 'voided'`
      )
      .get(orderId) as { total: number };
    // rowid tiebreak: created_at has one-second resolution, split payments often share it.
    const payments = this.db
      .prepare(
        `SELECT * FROM local_payments WHERE local_order_id = ? AND status = 'captured'
         ORDER BY created_at ASC, rowid ASC`
      )
      .all(orderId) as LocalPaymentRow[];
    // Includes adopted rows (v15): money the guest paid in the cloud before the till adopted it.
    const paidMinor = payments.reduce((sum, p) => sum + p.amount_minor, 0);
    return {
      totalMinor: total,
      paidMinor,
      remainingMinor: Math.max(0, total - paidMinor),
      closed: order.closed_at !== null && order.closed_at !== undefined,
      payments,
    };
  }

  /** Live (captured-payment) allocations of one item, in minor units. */
  private getAllocatedMinor(itemId: string): number {
    const row = this.db
      .prepare(
        `SELECT COALESCE(SUM(pa.amount_minor), 0) AS sum
         FROM local_payment_allocations pa JOIN local_payments p ON p.id = pa.payment_id
         WHERE pa.order_item_id = ? AND p.status = 'captured'`
      )
      .get(itemId) as { sum: number };
    return row.sum;
  }

  /**
   * What each live item may still take, as cloud-api's item-balances: the bill's worth is the
   * smaller of the total and the lines, less what was paid WITHOUT naming a line (a whole-amount
   * payment), spread over the lines in proportion; only captured allocations count.
   */
  getItemBalances(orderId: string): ItemBalance[] {
    const summary = this.getPaymentSummary(orderId);
    if (!summary) return [];
    const rows = this.db
      .prepare(
        `SELECT i.id AS id, i.line_total_minor AS lineTotalMinor,
                COALESCE((SELECT SUM(pa.amount_minor) FROM local_payment_allocations pa
                          JOIN local_payments p ON p.id = pa.payment_id
                          WHERE pa.order_item_id = i.id AND p.status = 'captured'), 0) AS allocatedMinor
         FROM local_order_items i
         WHERE i.local_order_id = ? AND i.status <> 'voided'
         ORDER BY i.created_at ASC, i.rowid ASC`
      )
      .all(orderId) as Array<{ id: string; lineTotalMinor: number; allocatedMinor: number }>;
    const onLines = rows.reduce((sum, r) => sum + r.allocatedMinor, 0);
    const linesSum = rows.reduce((sum, r) => sum + r.lineTotalMinor, 0);
    const wholeAmountPaid = Math.max(0, summary.paidMinor - onLines);
    const base = Math.max(0, Math.min(summary.totalMinor, linesSum) - wholeAmountPaid);
    const effective = effectiveLineTotals(rows, base);
    return rows.map((r) => {
      const lineTotalMinor = effective.get(r.id) ?? r.allocatedMinor;
      return {
        orderItemId: r.id,
        lineTotalMinor,
        allocatedMinor: r.allocatedMinor,
        remainingMinor: Math.max(0, lineTotalMinor - r.allocatedMinor),
      };
    });
  }

  getAllocations(paymentId: string): PaymentAllocationInput[] {
    return this.db
      .prepare(
        `SELECT order_item_id AS orderItemId, amount_minor AS amountMinor
         FROM local_payment_allocations WHERE payment_id = ? ORDER BY rowid`
      )
      .all(paymentId) as PaymentAllocationInput[];
  }

  getPayments(orderId: string): LocalPaymentRow[] {
    return this.db
      .prepare('SELECT * FROM local_payments WHERE local_order_id = ? ORDER BY created_at ASC')
      .all(orderId) as LocalPaymentRow[];
  }

  getPaymentById(id: string): LocalPaymentRow | null {
    const row = this.db.prepare('SELECT * FROM local_payments WHERE id = ?').get(id) as
      LocalPaymentRow | undefined;
    return row ?? null;
  }

  getItems(orderId: string): LocalOrderItemRow[] {
    return this.db
      .prepare('SELECT * FROM local_order_items WHERE local_order_id = ? ORDER BY created_at ASC')
      .all(orderId) as LocalOrderItemRow[];
  }

  getItemById(id: string): LocalOrderItemRow | null {
    const row = this.db.prepare('SELECT * FROM local_order_items WHERE id = ?').get(id) as
      LocalOrderItemRow | undefined;
    return row ?? null;
  }

  private nextLocalSequence(locationId: string, businessDate: string): number {
    const row = this.db
      .prepare(
        `SELECT COALESCE(MAX(local_sequence), 0) AS max FROM local_orders
         WHERE location_id = ? AND business_date = ?`
      )
      .get(locationId, businessDate) as { max: number };
    return row.max + 1;
  }
}
