import { and, eq, isNull, sql } from 'drizzle-orm';
import type { WorkerDb } from '../db/index.js';
import { schema } from '../db/index.js';
import type { PushPlatform } from './types.js';

/**
 * The subset of notification_delivery_status this worker ever writes.
 * The full enum lives in apps/cloud-api/src/database/schema/index.ts
 * (`notificationDeliveryStatusEnum`): queued | sent | delivered | failed | expired.
 * The worker moves rows out of `queued` only; `delivered` requires a
 * provider receipt pass (not implemented, see expo-push.provider.ts) and
 * `expired` is owned by cloud-api's retention logic.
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
          isNull(schema.pushTokens.revokedAt),
        ),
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

  async revokeToken(tenantId: string, token: string): Promise<void> {
    await this.db
      .update(schema.pushTokens)
      .set({ revokedAt: new Date(), updatedAt: new Date() })
      .where(
        and(
          eq(schema.pushTokens.tenantId, tenantId),
          eq(schema.pushTokens.token, token),
          // Idempotent: never move an already-revoked token's timestamp.
          isNull(schema.pushTokens.revokedAt),
        ),
      );
  }
}

/** Cheap liveness probe used by the health endpoint / startup logging. */
export async function pingDb(db: WorkerDb): Promise<void> {
  await db.execute(sql`select 1`);
}
