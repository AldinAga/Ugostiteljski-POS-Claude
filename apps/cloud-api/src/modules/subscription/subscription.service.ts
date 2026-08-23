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
   */
  async checkExpiry(): Promise<number> {
    const expired = await this.db
      .select()
      .from(schema.subscriptions)
      .where(
        and(
          eq(schema.subscriptions.status, 'active' as any),
          lte(schema.subscriptions.currentPeriodEnd, new Date())
        )
      );

    for (const sub of expired) {
      await this.db
        .update(schema.subscriptions)
        .set({ status: 'suspended' as any, updatedAt: new Date() })
        .where(eq(schema.subscriptions.id, sub.id));
      // The query above already filtered to status === 'active', so every row
      // here is by construction an active -> suspended crossing.
      await this.raiseSuspensionCrossing(sub.id, sub.tenantId, 'active', 'suspended', {
        currentPeriodEnd: sub.currentPeriodEnd,
        reason: 'period_ended',
      });
    }
    return expired.length;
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
    } catch (err: any) {
      this.logger.warn(`Failed to raise ${event.eventType} for ${event.dedupKey}: ${err?.message}`);
    }
  }
}
