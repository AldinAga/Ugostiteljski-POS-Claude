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
}

export interface RecordLocalPaymentInput {
  /** Client-generated durable id (see class doc). Generated here if the caller omits it. */
  id?: string;
  /**
   * Offline payment recording is CASH ONLY (see schema.sql's comment on local_payments) --
   * card/terminal payments genuinely require a live card-terminal/gateway connection, so this
   * field only ever validates as 'cash' at the route (order-routes.ts rejects anything else
   * with 400 before this method is ever called). Defaults to 'cash' when omitted.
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
 * `sendToKitchen` did: same aggregate, same idempotent-insert-then-outbox-row shape. Offline
 * payment recording is CASH ONLY -- card/terminal payments genuinely need a live connection to
 * a card terminal / payment gateway and are rejected by the route (see order-routes.ts) rather
 * than pretending to work offline.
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
   * True once this order's `order.created.offline` outbox event has been delivered to
   * cloud-api (i.e. a real `orders` row now exists there too). Derived from the outbox table
   * rather than a stored column — see schema.sql's comment on local_orders for why.
   */
  isSynced(id: string): boolean {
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
   * a 404).
   */
  recordPayment(orderId: string, input: RecordLocalPaymentInput): LocalOrderWithPayment | null {
    const order = this.getById(orderId);
    if (!order) return null;

    const id = input.id ?? randomUUID();
    const existingPayment = this.getPaymentById(id);
    if (existingPayment) {
      this.logger.info(
        { orderId, paymentId: id },
        'Local payment already exists for this id (idempotent record); returning existing state'
      );
      return { order, payment: existingPayment };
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
    });

    runInTransaction();

    const payment = this.getPaymentById(id);
    if (!payment) throw new Error('Failed to read back local payment after record');
    this.logger.info(
      { orderId, paymentId: id, amountMinor: input.amountMinor },
      'Payment recorded locally (pending cloud sync)'
    );
    return { order: this.getById(orderId)!, payment };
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
