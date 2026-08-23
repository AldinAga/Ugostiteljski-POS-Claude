import { and, eq, isNull, sql } from 'drizzle-orm';
import type { WorkerDb } from '../db/index.js';
import { schema } from '../db/index.js';
import { parseDeliveryTickets, type DeliveryTicket } from './receipt-types.js';
import type { PushPlatform } from './types.js';

/**
 * The subset of notification_delivery_status this worker ever writes.
 * The full enum lives in apps/cloud-api/src/database/schema/index.ts
 * (`notificationDeliveryStatusEnum`): queued | sent | delivered | failed | expired.
 * The worker writes queued -> sent/failed on the send pass and
 * sent -> delivered/failed on the delayed RECEIPTS pass (see
 * ./receipt-reconciliation.service.ts). `expired` is owned by cloud-api's
 * retention logic and is never written here.
 */
export type WorkerDeliveryStatus = 'queued' | 'sent' | 'delivered' | 'failed' | 'expired';

export interface ActivePushToken {
  id: string;
  token: string;
  platform: PushPlatform;
}

/**
 * Everything the push worker needs from the database, expressed as an
 * interface so the job logic is testable without Postgres and so a future
 * transport (e.g. calling back into cloud-api over HTTP) can be swapped in.
 */
export interface DeliveryStore {
  /** Current status of a delivery row, or null when the row is gone. */
  getDeliveryStatus(deliveryId: string): Promise<WorkerDeliveryStatus | null>;
  /** Active (non-revoked) tokens for one employee, resolved at SEND time. */
  listActiveTokens(tenantId: string, employeeId: string): Promise<ActivePushToken[]>;
  markSent(deliveryId: string, providerMessageId: string | undefined): Promise<void>;
  markFailed(deliveryId: string, error: string): Promise<void>;
  /**
   * Move a `sent` row to `delivered` (+ delivered_at). Only the receipts pass
   * calls this, and only on evidence of an `ok` provider receipt.
   */
  markDelivered(deliveryId: string): Promise<void>;
  /**
   * Persist every (ticket id, device token) pair a send produced, so the
   * delayed receipts pass can ask about them and map an error back to the
   * exact token to revoke.
   */
  saveProviderTickets(deliveryId: string, tickets: DeliveryTicket[]): Promise<void>;
  /** Read back what saveProviderTickets stored; [] when there is nothing. */
  getProviderTickets(deliveryId: string): Promise<DeliveryTicket[]>;
  /** Set push_tokens.revoked_at for a dead device token (idempotent). */
  revokeToken(tenantId: string, token: string): Promise<void>;
}

/**
 * Drizzle-backed DeliveryStore against the SAME schema objects cloud-api
 * uses (re-exported through src/db/schema.ts), so a column rename there is a
 * compile error here rather than a silent no-op UPDATE.
 */
export class DrizzleDeliveryStore implements DeliveryStore {
  constructor(private readonly db: WorkerDb) {}

  async getDeliveryStatus(deliveryId: string): Promise<WorkerDeliveryStatus | null> {
    const rows = await this.db
      .select({ status: schema.notificationDeliveries.status })
      .from(schema.notificationDeliveries)
      .where(eq(schema.notificationDeliveries.id, deliveryId))
      .limit(1);
    return (rows[0]?.status as WorkerDeliveryStatus | undefined) ?? null;
  }

  async listActiveTokens(tenantId: string, employeeId: string): Promise<ActivePushToken[]> {
    const rows = await this.db
      .select({
        id: schema.pushTokens.id,
        token: schema.pushTokens.token,
        platform: schema.pushTokens.platform,
      })
      .from(schema.pushTokens)
      .where(
        and(
          eq(schema.pushTokens.tenantId, tenantId),
          eq(schema.pushTokens.employeeId, employeeId),
          isNull(schema.pushTokens.revokedAt)
        )
      );
    return rows.map((r) => ({ id: r.id, token: r.token, platform: r.platform as PushPlatform }));
  }

  async markSent(deliveryId: string, providerMessageId: string | undefined): Promise<void> {
    const now = new Date();
    await this.db
      .update(schema.notificationDeliveries)
      .set({
        status: 'sent',
        sentAt: now,
        // Clear any error left by a previous failed attempt so the row does
        // not read as "sent, but here is a scary error".
        error: null,
        ...(providerMessageId ? { providerMessageId } : {}),
      })
      .where(eq(schema.notificationDeliveries.id, deliveryId));
  }

  async markFailed(deliveryId: string, error: string): Promise<void> {
    const now = new Date();
    await this.db
      .update(schema.notificationDeliveries)
      .set({ status: 'failed', failedAt: now, error })
      .where(eq(schema.notificationDeliveries.id, deliveryId));
  }

  async markDelivered(deliveryId: string): Promise<void> {
    const now = new Date();
    await this.db
      .update(schema.notificationDeliveries)
      .set({ status: 'delivered', deliveredAt: now, error: null })
      .where(
        and(
          eq(schema.notificationDeliveries.id, deliveryId),
          // Only ever a sent -> delivered transition. Guarding in SQL means two
          // racing receipt polls cannot resurrect a row that has since been
          // failed or expired.
          eq(schema.notificationDeliveries.status, 'sent')
        )
      );
  }

  async saveProviderTickets(deliveryId: string, tickets: DeliveryTicket[]): Promise<void> {
    await this.db
      .update(schema.notificationDeliveries)
      .set({ providerTickets: tickets })
      .where(eq(schema.notificationDeliveries.id, deliveryId));
  }

  async getProviderTickets(deliveryId: string): Promise<DeliveryTicket[]> {
    const rows = await this.db
      .select({ providerTickets: schema.notificationDeliveries.providerTickets })
      .from(schema.notificationDeliveries)
      .where(eq(schema.notificationDeliveries.id, deliveryId))
      .limit(1);
    // jsonb: the database cannot enforce the shape, so narrow rather than cast.
    return parseDeliveryTickets(rows[0]?.providerTickets);
  }

  async revokeToken(tenantId: string, token: string): Promise<void> {
    await this.db
      .update(schema.pushTokens)
      .set({ revokedAt: new Date(), updatedAt: new Date() })
      .where(
        and(
          eq(schema.pushTokens.tenantId, tenantId),
          eq(schema.pushTokens.token, token),
          // Idempotent: never move an already-revoked token's timestamp.
          isNull(schema.pushTokens.revokedAt)
        )
      );
  }
}

/** Cheap liveness probe used by the health endpoint / startup logging. */
export async function pingDb(db: WorkerDb): Promise<void> {
  await db.execute(sql`select 1`);
}
