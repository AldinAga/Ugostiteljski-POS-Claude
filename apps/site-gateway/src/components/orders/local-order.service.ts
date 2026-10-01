import { randomUUID } from 'node:crypto';
import type Database from 'better-sqlite3';
import type { Logger } from '../../core/logger.js';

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
}

/** A cloud order's state as the till read it (cloud-api GET /orders/:id), to mirror locally. */
export interface AdoptCloudOrderInput {
  id: string;
  tenantId: string;
  locationId: string;
  tableId?: string;
  areaId?: string;
  currency: string;
  businessDate?: string;
  /** Payments the cloud had captured before adoption (QR guest paid online, part or all). */
  payments: Array<{
    id: string;
    methodType: string;
    amountMinor: number;
    tipMinor?: number;
    reference?: string | null;
  }>;
  items: Array<{
    id: string;
    productId?: string | null;
    productName: string;
    quantity: number;
    unitPriceMinor: number;
    lineTotalMinor: number;
    status: string;
    modifiers?: Array<{
      modifierId?: string;
      name: string;
      priceDeltaMinor: number;
      quantity?: number;
    }>;
    note?: string | null;
  }>;
}

export class AdoptConflictError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'AdoptConflictError';
  }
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
  | 'ITEM_VOID_BELOW_PAID';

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
}

export interface VoidLocalItemInput {
  employeeId?: string;
  reason?: string;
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
export class LocalOrderService {
  private readonly db: Database.Database;
  private readonly logger: Logger;

  constructor(db: Database.Database, logger: Logger) {
    this.db = db;
    this.logger = logger;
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

    const businessDate = input.businessDate ?? new Date().toISOString().slice(0, 10);
    const type = input.type ?? 'dine_in';
    const guestCount = input.guestCount ?? 1;
    const currency = input.currency ?? 'RSD';
    const localSequence = this.nextLocalSequence(input.locationId, businessDate);

    const outboxPayload = {
      clientOrderId: id,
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
   * The table's current bill on this gateway: the newest order for the table that is not yet
   * paid in full. This is what lets the till reopen an occupied table with the WAN down -- the
   * bill lives here, not only in the cloud. Scoped to the authenticated device's tenant (and
   * location, when the device is bound to one); another tenant's table id never matches.
   *
   * An abandoned bill -- no live (non-voided) item, opened before today's business day or more
   * than 12 hours ago -- is ignored. Nothing ever closes such an order (closing needs payments
   * reaching a total), so without this it would shadow every later bill on the table, including
   * a new QR order the till must adopt from the cloud.
   */
  findOpenOrderForTable(
    tableId: string,
    scope: { tenantId: string; locationId?: string }
  ): LocalOrderWithItems | null {
    const params: unknown[] = [scope.tenantId, tableId];
    let sql = `SELECT * FROM local_orders o
               WHERE o.tenant_id = ? AND o.table_id = ? AND o.closed_at IS NULL
                 AND (
                   EXISTS (SELECT 1 FROM local_order_items i
                           WHERE i.local_order_id = o.id AND i.status <> 'voided')
                   OR (o.business_date >= date('now')
                       AND o.created_at >= datetime('now', '-12 hours'))
                 )`;
    if (scope.locationId) {
      sql += ' AND o.location_id = ?';
      params.push(scope.locationId);
    }
    sql += ' ORDER BY o.created_at DESC, o.rowid DESC LIMIT 1';
    const order = this.db.prepare(sql).get(...params) as LocalOrderRow | undefined;
    if (!order) return null;
    return { order, items: this.getItems(order.id) };
  }

  /**
   * Mirrors a bill that was opened in the cloud (a QR guest order) so the till can keep working
   * on it through this gateway -- add, send, void and pay then follow the normal local-first
   * path, and with the WAN down the table still reopens from here.
   *
   * Writes NO outbox event. The order, its items and the amount already paid all exist in the
   * cloud; replaying them as order.created / item_added events would add every guest item a
   * second time on sync. Only what the till does AFTER adoption produces events, exactly as for a
   * bill opened here, and those reference the same ids the cloud already knows.
   *
   * Idempotent: adopting an order this gateway already has returns the existing state and
   * changes nothing (`created: false`), so a retried adopt or a second till cannot overwrite
   * local work with an older cloud snapshot. An id that belongs to another tenant, or an item id
   * already used by another order, is refused (AdoptConflictError / null).
   */
  adoptCloudOrder(
    input: AdoptCloudOrderInput
  ): (LocalOrderWithItems & { created: boolean }) | null {
    const existing = this.getById(input.id);
    if (existing) {
      if (existing.tenant_id !== input.tenantId) return null;
      return { order: existing, items: this.getItems(existing.id), created: false };
    }

    const businessDate = input.businessDate ?? new Date().toISOString().slice(0, 10);

    this.db.transaction(() => {
      const itemOwner = this.db.prepare(
        'SELECT local_order_id FROM local_order_items WHERE id = ?'
      );
      for (const item of input.items) {
        if (itemOwner.get(item.id)) {
          throw new AdoptConflictError('Stavka već pripada drugoj porudžbini');
        }
      }
      for (const payment of input.payments) {
        if (this.getPaymentById(payment.id)) {
          throw new AdoptConflictError('Plaćanje već pripada drugoj porudžbini');
        }
      }

      this.db
        .prepare(
          `INSERT INTO local_orders (
             id, tenant_id, location_id, table_id, area_id, type, currency, business_date,
             local_sequence, adopted_at
           ) VALUES (?, ?, ?, ?, ?, 'dine_in', ?, ?, ?, datetime('now'))`
        )
        .run(
          input.id,
          input.tenantId,
          input.locationId,
          input.tableId ?? null,
          input.areaId ?? null,
          input.currency,
          businessDate,
          this.nextLocalSequence(input.locationId, businessDate)
        );

      // Payments the guest already made in the cloud are mirrored as real rows (adopted = 1), so
      // the closing fiscal receipt lists every tender and they sum to the total, and the
      // overpayment guard sees the true remainder. No outbox row: the cloud already has them.
      const insertPayment = this.db.prepare(
        `INSERT INTO local_payments (
           id, local_order_id, tenant_id, location_id, method_type, amount_minor, tip_minor,
           currency, reference, status, adopted
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'captured', 1)`
      );
      for (const payment of input.payments) {
        insertPayment.run(
          payment.id,
          input.id,
          input.tenantId,
          input.locationId,
          payment.methodType,
          payment.amountMinor,
          payment.tipMinor ?? 0,
          input.currency,
          payment.reference ?? null
        );
      }

      const insertItem = this.db.prepare(
        `INSERT INTO local_order_items (
           id, local_order_id, product_id, product_name, quantity, unit_price_minor,
           line_total_minor, status, modifiers_json, note
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      );
      for (const item of input.items) {
        // The till only distinguishes pending / sent / voided. Anything the kitchen already has
        // (in_progress, ready, served) is "sent" for the till's purposes.
        const status =
          item.status === 'voided' || item.status === 'cancelled'
            ? 'voided'
            : item.status === 'pending'
              ? 'pending'
              : 'sent';
        const modifiers = (item.modifiers ?? []).map((m) => ({
          modifierId: m.modifierId ?? '',
          name: m.name,
          priceDeltaMinor: m.priceDeltaMinor,
          quantity: m.quantity ?? 1,
        }));
        insertItem.run(
          item.id,
          input.id,
          item.productId ?? null,
          item.productName,
          item.quantity,
          item.unitPriceMinor,
          // The cloud's own line total is what the guest owes; it is not re-derived here.
          item.lineTotalMinor,
          status,
          JSON.stringify(modifiers),
          item.note ?? null
        );
      }
    })();

    this.logger.info(
      { orderId: input.id, itemCount: input.items.length },
      'Cloud order adopted locally (no outbox events: it already exists in the cloud)'
    );
    const order = this.getById(input.id)!;
    return { order, items: this.getItems(input.id), created: true };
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
    const outboxPayload = {
      clientOrderId: orderId,
      clientItemId: itemId,
      tenantId: order.tenant_id,
      locationId: order.location_id,
      employeeId: input.employeeId ?? null,
      reason,
    };

    this.db.transaction(() => {
      const summary = this.getPaymentSummary(orderId)!;
      const current = this.getItemById(itemId)!;
      if (current.status === 'voided') return; // retried request: nothing more to write
      if (summary.closed) {
        throw new PaymentGuardError('ORDER_CLOSED', 'Račun je plaćen');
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

      this.db
        .prepare(
          `INSERT INTO outbox (id, aggregate_type, aggregate_id, event_type, payload)
           VALUES (?, 'order', ?, 'order.item_voided.offline', ?)`
        )
        .run(randomUUID(), orderId, JSON.stringify(outboxPayload));

      this.db
        .prepare(`UPDATE local_orders SET updated_at = datetime('now') WHERE id = ?`)
        .run(orderId);

      if (summary.paidMinor > 0 && summary.paidMinor === newTotal) {
        this.db
          .prepare(
            `UPDATE local_orders SET closed_at = datetime('now') WHERE id = ? AND closed_at IS NULL`
          )
          .run(orderId);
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
      this.logger.info(
        { orderId, paymentId: id },
        'Local payment already exists for this id (idempotent record); returning existing state'
      );
      return { order, payment: existingPayment, summary: this.getPaymentSummary(orderId)! };
    }

    const methodType = input.methodType ?? 'cash';
    const tipMinor = input.tipMinor ?? 0;
    const currency = input.currency ?? order.currency;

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
    };

    const runInTransaction = this.db.transaction(() => {
      // Guards evaluated inside the same transaction as the insert, so the remainder they check
      // is the one the write lands against.
      const summary = this.getPaymentSummary(orderId)!;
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

      this.db
        .prepare(
          `INSERT INTO outbox (id, aggregate_type, aggregate_id, event_type, payload)
           VALUES (?, 'order', ?, 'order.payment_recorded.offline', ?)`
        )
        .run(randomUUID(), orderId, JSON.stringify(outboxPayload));

      this.db
        .prepare(`UPDATE local_orders SET updated_at = datetime('now') WHERE id = ?`)
        .run(orderId);

      if (summary.paidMinor + input.amountMinor === summary.totalMinor) {
        this.db
          .prepare(
            `UPDATE local_orders SET closed_at = datetime('now') WHERE id = ? AND closed_at IS NULL`
          )
          .run(orderId);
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
    // A payment adopted from the cloud was taken there (QR guest, online); refunding it is the
    // cloud's business, and a local void would have no event to carry it anywhere.
    if (existing.adopted) {
      throw new PaymentGuardError(
        'PAYMENT_ADOPTED',
        'Uplata je izvršena preko QR menija — storno se radi na serveru'
      );
    }

    const reason = input.reason?.trim() ? input.reason.trim() : null;
    const outboxPayload = {
      clientOrderId: orderId,
      clientPaymentId: paymentId,
      tenantId: order.tenant_id,
      locationId: order.location_id,
      employeeId: input.employeeId ?? null,
      reason,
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
