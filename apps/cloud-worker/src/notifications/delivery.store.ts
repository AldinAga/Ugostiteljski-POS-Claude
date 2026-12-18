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

/** 'missing' = no tenants row: the caller must treat it as blocked, never as live. */
export type TenantDemoState = 'demo' | 'live' | 'missing';

export interface ActivePushToken {
  id: string;
  token: string;
  platform: PushPlatform;
}

/**
 * The full identity of the delivery row a job is allowed to touch.
 *
 * WHY THIS IS NOT JUST AN ID: a queue job carries BOTH a delivery id and the
 * tenant/recipient it claims to be for, and the two are used for different
 * things — tokens are resolved from (tenant_id, recipient_id) while the row
 * that gets written is named by notificationDeliveryId. Keying the writes on
 * the id ALONE means a malformed or replayed job whose id does not belong to
 * its own tenant/recipient would push to one employee's devices and reconcile
 * a different tenant's row. Carrying the whole tuple into every predicate
 * makes that mismatch a zero-row no-op in SQL instead of a cross-tenant write.
 *
 * `employeeId` is optional because the receipts pass genuinely does not have
 * one: its job payload is (deliveryId, tenantId, check, maxChecks). It scopes
 * by tenant, which is the boundary that matters there.
 */
export interface DeliveryScope {
  /** notification_deliveries.id */
  deliveryId: string;
  /** notification_deliveries.tenant_id the job claims the row belongs to. */
  tenantId: string;
  /** notification_deliveries.employee_id, when the job names a recipient. */
  employeeId?: string | undefined;
}

/**
 * Everything the push worker needs from the database, expressed as an
 * interface so the job logic is testable without Postgres and so a future
 * transport (e.g. calling back into cloud-api over HTTP) can be swapped in.
 *
 * Every delivery-row method takes a DeliveryScope rather than a bare id, so
 * "this job may only touch its own tenant's row" is enforced by the query
 * itself and cannot be forgotten at a call site.
 */
export interface DeliveryStore {
  /**
   * Current status of the scoped delivery row, or null when no row matches
   * the scope — which covers both "the row is gone" and "the row exists but
   * belongs to another tenant/employee". Neither is actionable by this job.
   */
  getDeliveryStatus(scope: DeliveryScope): Promise<WorkerDeliveryStatus | null>;
  /**
   * tenants.is_demo, read fresh per job by the tenant id on the job. A demo tenant never
   * reaches a real push/e-mail/webhook provider (see NotificationWorker.process).
   */
  getTenantDemoState(tenantId: string): Promise<TenantDemoState>;
  /**
   * `failed` only if the row is still `queued`. The UPDATE is the guard, so a row another
   * attempt already moved to sent/delivered/failed is never overwritten. True when it claimed.
   */
  markFailedIfQueued(scope: DeliveryScope, error: string): Promise<boolean>;
  /** Active (non-revoked) tokens for one employee, resolved at SEND time. */
  listActiveTokens(tenantId: string, employeeId: string): Promise<ActivePushToken[]>;
  markSent(scope: DeliveryScope, providerMessageId: string | undefined): Promise<void>;
  markFailed(scope: DeliveryScope, error: string): Promise<void>;
  /**
   * Move a `sent` row to `delivered` (+ delivered_at). Only the receipts pass
   * calls this, and only on evidence of an `ok` provider receipt.
   */
  markDelivered(scope: DeliveryScope): Promise<void>;
  /**
   * Persist every (ticket id, device token) pair a send produced, so the
   * delayed receipts pass can ask about them and map an error back to the
   * exact token to revoke.
   */
  saveProviderTickets(scope: DeliveryScope, tickets: DeliveryTicket[]): Promise<void>;
  /** Read back what saveProviderTickets stored; [] when there is nothing. */
  getProviderTickets(scope: DeliveryScope): Promise<DeliveryTicket[]>;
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

  /**
   * The one place the "which row may this job touch" predicate is built.
   *
   * NOTE on the employee_id term: the column is nullable (ON DELETE SET NULL
   * from employees). A row whose recipient has since been deleted therefore
   * matches no scope that names an employee, and the job treats it as absent
   * rather than reconciling a row whose ownership it can no longer verify.
   * That is the intended trade: a delivery to a deleted employee has nowhere
   * to go anyway (listActiveTokens returns nothing for them).
   */
  private scopedTo(scope: DeliveryScope, ...extra: Array<ReturnType<typeof eq>>) {
    return and(
      eq(schema.notificationDeliveries.id, scope.deliveryId),
      eq(schema.notificationDeliveries.tenantId, scope.tenantId),
      ...(scope.employeeId ? [eq(schema.notificationDeliveries.employeeId, scope.employeeId)] : []),
      ...extra
    );
  }

  async getDeliveryStatus(scope: DeliveryScope): Promise<WorkerDeliveryStatus | null> {
    const rows = await this.db
      .select({ status: schema.notificationDeliveries.status })
      .from(schema.notificationDeliveries)
      .where(this.scopedTo(scope))
      .limit(1);
    return (rows[0]?.status as WorkerDeliveryStatus | undefined) ?? null;
  }

  async getTenantDemoState(tenantId: string): Promise<TenantDemoState> {
    const rows = await this.db
      .select({ isDemo: schema.tenants.isDemo })
      .from(schema.tenants)
      .where(eq(schema.tenants.id, tenantId))
      .limit(1);
    if (!rows[0]) return 'missing';
    return rows[0].isDemo === true ? 'demo' : 'live';
  }

  async markFailedIfQueued(scope: DeliveryScope, error: string): Promise<boolean> {
    const claimed = await this.db
      .update(schema.notificationDeliveries)
      .set({ status: 'failed', failedAt: new Date(), error })
      .where(this.scopedTo(scope, eq(schema.notificationDeliveries.status, 'queued')))
      .returning({ id: schema.notificationDeliveries.id });
    return claimed.length > 0;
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

  async markSent(scope: DeliveryScope, providerMessageId: string | undefined): Promise<void> {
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
      .where(this.scopedTo(scope));
  }

  async markFailed(scope: DeliveryScope, error: string): Promise<void> {
    const now = new Date();
    await this.db
      .update(schema.notificationDeliveries)
      .set({ status: 'failed', failedAt: now, error })
      .where(this.scopedTo(scope));
  }

  async markDelivered(scope: DeliveryScope): Promise<void> {
    const now = new Date();
    await this.db
      .update(schema.notificationDeliveries)
      .set({ status: 'delivered', deliveredAt: now, error: null })
      .where(
        // Only ever a sent -> delivered transition. Guarding in SQL means two
        // racing receipt polls cannot resurrect a row that has since been
        // failed or expired.
        this.scopedTo(scope, eq(schema.notificationDeliveries.status, 'sent'))
      );
  }

  async saveProviderTickets(scope: DeliveryScope, tickets: DeliveryTicket[]): Promise<void> {
    await this.db
      .update(schema.notificationDeliveries)
      .set({ providerTickets: tickets })
      .where(this.scopedTo(scope));
  }

  async getProviderTickets(scope: DeliveryScope): Promise<DeliveryTicket[]> {
    const rows = await this.db
      .select({ providerTickets: schema.notificationDeliveries.providerTickets })
      .from(schema.notificationDeliveries)
      .where(this.scopedTo(scope))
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
