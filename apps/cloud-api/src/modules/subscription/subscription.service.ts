import { errorMessage } from '../../common/errors';
import { Injectable, Inject, Logger } from '@nestjs/common';
import * as schema from '../../database/schema';
import { eq, and, desc, lte } from 'drizzle-orm';
import { NotificationsService } from '../notifications/notifications.service';
import type { BusinessEvent } from '../notifications/notification-rule-engine.service';

@Injectable()
export class SubscriptionService {
  private readonly logger = new Logger(SubscriptionService.name);

  constructor(
    @Inject('DRIZZLE_DB') private db: any,
    // Optional so a raw `new SubscriptionService(db)` keeps working in unit
    // tests that don't care about notifications; Nest DI always supplies the
    // real singleton via SubscriptionModule's NotificationsModule import.
    // Every call site guards with `this.notifications?.`.
    private readonly notifications?: NotificationsService
  ) {}

  async create(data: {
    tenantId: string;
    planId: string;
    status?: string;
    currentPeriodStart?: Date;
    currentPeriodEnd?: Date;
    trialEnd?: Date;
  }) {
    const [subscription] = await this.db
      .insert(schema.subscriptions)
      .values({
        id: crypto.randomUUID(),
        tenantId: data.tenantId,
        planId: data.planId,
        status: (data.status || 'active') as any,
        currentPeriodStart: data.currentPeriodStart ?? new Date(),
        currentPeriodEnd: data.currentPeriodEnd ?? new Date(Date.now() + 30 * 24 * 60 * 60 * 1000),
        trialEnd: data.trialEnd,
        cancelAtPeriodEnd: false,
        createdAt: new Date(),
        updatedAt: new Date(),
      })
      .returning();
    return subscription;
  }

  async findById(id: string) {
    const [subscription] = await this.db
      .select()
      .from(schema.subscriptions)
      .where(eq(schema.subscriptions.id, id))
      .limit(1);
    return subscription;
  }

  async findByTenant(tenantId: string) {
    return this.db
      .select()
      .from(schema.subscriptions)
      .where(eq(schema.subscriptions.tenantId, tenantId))
      .orderBy(desc(schema.subscriptions.createdAt));
  }

  async getCurrentForTenant(tenantId: string) {
    const [subscription] = await this.db
      .select()
      .from(schema.subscriptions)
      .where(eq(schema.subscriptions.tenantId, tenantId))
      .orderBy(desc(schema.subscriptions.createdAt))
      .limit(1);
    return subscription;
  }

  async updatePlan(id: string, planId: string) {
    // Prior plan is read only so the producer below can tell a real plan
    // CHANGE from a no-op re-save of the same plan (see raiseSubscriptionEvent).
    const previous = await this.findById(id);

    const [subscription] = await this.db
      .update(schema.subscriptions)
      .set({ planId, updatedAt: new Date() })
      .where(eq(schema.subscriptions.id, id))
      .returning();

    if (subscription && previous?.planId && previous.planId !== planId) {
      await this.raiseSubscriptionEvent({
        tenantId: subscription.tenantId,
        eventType: 'subscription.entitlement_changed',
        dedupKey: `subscription.entitlement_changed:${id}`,
        title: 'Entitlement promenjen',
        body: 'Plan pretplate je promenjen — modul entitlementi su ažurirani.',
        payload: { subscriptionId: id, previousPlanId: previous.planId, planId },
      });
    }

    return subscription;
  }

  async cancelAtPeriodEnd(id: string) {
    const [subscription] = await this.db
      .update(schema.subscriptions)
      .set({ cancelAtPeriodEnd: true, updatedAt: new Date() })
      .where(eq(schema.subscriptions.id, id))
      .returning();
    return subscription;
  }

  /**
   * Extends/renews a subscription to a new `currentPeriodEnd` — the central-admin
   * "Produži" action. Also clears `cancelAtPeriodEnd` and forces `status` back to
   * `active`: renewing a subscription that was mid-cancellation or already expired
   * is exactly how an operator overrides both of those states, so leaving either
   * one in place after a manual renewal would silently undo the renewal at the
   * next expiry/cancellation check.
   */
  async renewPeriod(id: string, periodEnd: Date) {
    const [subscription] = await this.db
      .update(schema.subscriptions)
      .set({
        currentPeriodEnd: periodEnd,
        cancelAtPeriodEnd: false,
        status: 'active' as any,
        updatedAt: new Date(),
      })
      .where(eq(schema.subscriptions.id, id))
      .returning();
    return subscription;
  }

  async setStatus(id: string, status: string) {
    // Prior status is read only so the producer below fires on an actual
    // status CROSSING into/out of `suspended`, never on a re-save of the same
    // status (mirrors InventoryService.raiseStockThresholdEvents' discipline).
    const previous = await this.findById(id);

    const [subscription] = await this.db
      .update(schema.subscriptions)
      .set({ status: status as any, updatedAt: new Date() })
      .where(eq(schema.subscriptions.id, id))
      .returning();

    if (subscription) {
      await this.raiseSuspensionCrossing(id, subscription.tenantId, previous?.status, status);
    }

    return subscription;
  }

  /**
   * Check for subscriptions whose period has ended and mark them suspended.
   *
   * Returns the number of subscriptions THIS call actually transitioned.
   *
   * The select cannot be trusted as the list of crossings. Two API instances
   * run this cron concurrently and both read the same candidate rows; if each
   * then raised off its own pre-read list, both would fire
   * `subscription.suspended` for the same subscription. That rule is LOCKED and
   * critical with cooldownSeconds 0 (§26/§28 — see raiseSuspensionCrossing),
   * so the engine will not collapse the duplicate and users cannot silence it
   * by preference: the duplicate lands as a second critical alert on every
   * active employee of the tenant.
   *
   * So the UPDATE carries the `status = 'active'` predicate and the crossing is
   * driven off the row it RETURNS. Postgres serialises the two updates on the
   * row; exactly one sees `active` and returns a row, the loser matches nothing
   * and raises nothing. The transition itself is the arbiter, not the read.
   *
   * The scan is bounded per run because it is otherwise unbounded across every
   * tenant on the platform, and the loop below issues one UPDATE per row. A
   * backlog larger than the batch is simply picked up by the next tick — expiry
   * is not time-critical to the minute, and a bounded tick is preferable to one
   * cron run holding a connection open across the entire platform's expiries.
   */
  private static readonly EXPIRY_BATCH_SIZE = 500;

  async checkExpiry(): Promise<number> {
    const candidates = await this.db
      .select()
      .from(schema.subscriptions)
      .where(
        and(
          eq(schema.subscriptions.status, 'active' as any),
          lte(schema.subscriptions.currentPeriodEnd, new Date())
        )
      )
      .limit(SubscriptionService.EXPIRY_BATCH_SIZE);

    let suspended = 0;
    for (const sub of candidates) {
      const [updated] = await this.db
        .update(schema.subscriptions)
        .set({ status: 'suspended' as any, updatedAt: new Date() })
        .where(
          and(eq(schema.subscriptions.id, sub.id), eq(schema.subscriptions.status, 'active' as any))
        )
        .returning();

      // Lost the race to another instance (or the row left `active` between
      // the read and the write) — that instance owns the alert, not us.
      if (!updated) continue;

      suspended++;
      await this.raiseSuspensionCrossing(sub.id, updated.tenantId, 'active', 'suspended', {
        currentPeriodEnd: sub.currentPeriodEnd,
        reason: 'period_ended',
      });
    }
    return suspended;
  }

  /**
   * Notification-engine producer for the `subscription` category (Phase 6 §24,
   * catalog entry `subscription.suspended` — a LOCKED critical rule per §26).
   *
   * Fires only on a real transition of `subscriptions.status` into or out of
   * `suspended`, so a repeated setStatus('suspended') on an already-suspended
   * subscription is a no-op here. Leaving `suspended` for any other status is
   * the recovery: it re-fires the SAME dedupKey with `recovered: true`, which
   * is what pairs it back to the original alert (§28).
   *
   * Deliberately NOT wired: `subscription.expired`. The `subscription_status`
   * DB enum has no `expired` value at all — expiry is modelled as `suspended`
   * (see checkExpiry above and central-admin.mappers.ts), which this producer
   * already covers. Mapping the enum's `canceled` to "expired" would conflate a
   * deliberate cancellation with a lapsed subscription, i.e. invent semantics
   * the schema does not have.
   */
  private async raiseSuspensionCrossing(
    id: string,
    tenantId: string,
    previousStatus: string | undefined,
    newStatus: string,
    extraPayload: Record<string, unknown> = {}
  ) {
    const wasSuspended = previousStatus === 'suspended';
    const isSuspended = newStatus === 'suspended';
    if (wasSuspended === isSuspended) return; // no crossing — stay idempotent

    await this.raiseSubscriptionEvent({
      tenantId,
      eventType: 'subscription.suspended',
      dedupKey: `subscription.suspended:${id}`,
      title: isSuspended ? 'Pretplata suspendovana' : 'Pretplata ponovo aktivna',
      body: isSuspended
        ? 'Pretplata je suspendovana — pristup modulima može biti ograničen.'
        : undefined,
      recovered: !isSuspended,
      payload: { subscriptionId: id, previousStatus, status: newStatus, ...extraPayload },
    });
  }

  /**
   * Best-effort raise: a notification-pipeline failure must never fail (or
   * retroactively invalidate) the subscription write that already committed.
   */
  private async raiseSubscriptionEvent(event: BusinessEvent) {
    if (!this.notifications) return;
    try {
      await this.notifications.raiseEvent(event);
    } catch (err) {
      this.logger.warn(
        `Failed to raise ${event.eventType} for ${event.dedupKey}: ${errorMessage(err)}`
      );
    }
  }
}
