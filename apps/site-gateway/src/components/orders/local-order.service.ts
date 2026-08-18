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
 * Deliberately out of scope for this slice (see the design doc's "Deferred" section):
 * add-item, send-to-kitchen, payments, cash shifts, and catalog cache all remain cloud-direct.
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
        'Local order already exists for this id (idempotent create); returning existing row',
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
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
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
          localSequence,
        );

      this.db
        .prepare(
          `INSERT INTO outbox (id, aggregate_type, aggregate_id, event_type, payload)
           VALUES (?, 'order', ?, 'order.created.offline', ?)`,
        )
        .run(randomUUID(), id, JSON.stringify(outboxPayload));
    });

    runInTransaction();

    const created = this.getById(id);
    if (!created) throw new Error('Failed to read back local order after create');
    this.logger.info(
      { orderId: id, localSequence, locationId: input.locationId },
      'Order created locally (pending cloud sync)',
    );
    return created;
  }

  getById(id: string): LocalOrderRow | null {
    const row = this.db.prepare('SELECT * FROM local_orders WHERE id = ?').get(id) as
      | LocalOrderRow
      | undefined;
    return row ?? null;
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
         ORDER BY created_at DESC LIMIT 1`,
      )
      .get(id) as { processed_at: string | null } | undefined;
    return !!row?.processed_at;
  }

  private nextLocalSequence(locationId: string, businessDate: string): number {
    const row = this.db
      .prepare(
        `SELECT COALESCE(MAX(local_sequence), 0) AS max FROM local_orders
         WHERE location_id = ? AND business_date = ?`,
      )
      .get(locationId, businessDate) as { max: number };
    return row.max + 1;
  }
}
