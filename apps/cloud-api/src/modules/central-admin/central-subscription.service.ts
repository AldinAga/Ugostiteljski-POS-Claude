import { Inject, Injectable, NotFoundException } from '@nestjs/common';
import * as schema from '../../database/schema';
import { count, desc, eq } from 'drizzle-orm';
import { ALL_MODULES } from '@pos/module-registry';
import { SubscriptionService } from '../subscription/subscription.service';
import { EntitlementService } from '../subscription/entitlement.service';
import { CentralPlanService } from './central-plan.service';
import { dbSubscriptionStatusToFrontend } from './central-admin.mappers';

/**
 * Handles `/central/subscriptions`. This is a thin orchestration layer over the
 * EXISTING `SubscriptionService` (create/updatePlan/cancelAtPeriodEnd/setStatus,
 * already implemented against the `subscriptions` table — not reimplemented here)
 * plus the EXISTING `EntitlementService.issueSnapshot` (real Ed25519 signing, also
 * not reimplemented). Its only new responsibility is: after any subscription
 * create / plan-change / status-change, build the `moduleEntitlements` array from
 * the target plan's `features` against the full `@pos/module-registry` catalog and
 * issue a freshly signed entitlement snapshot with an incremented revision.
 */
@Injectable()
export class CentralSubscriptionService {
  constructor(
    @Inject('DRIZZLE_DB') private readonly db: any,
    private readonly subscriptionService: SubscriptionService,
    private readonly planService: CentralPlanService,
    private readonly entitlementService: EntitlementService,
  ) {}

  async list(params: { page?: number; pageSize?: number } = {}) {
    const page = Math.max(params.page ?? 1, 1);
    const pageSize = Math.min(Math.max(params.pageSize ?? 50, 1), 200);
    const offset = (page - 1) * pageSize;

    const rows = await this.db
      .select()
      .from(schema.subscriptions)
      .orderBy(desc(schema.subscriptions.createdAt))
      .limit(pageSize)
      .offset(offset);

    const [totalRow] = await this.db.select({ value: count() }).from(schema.subscriptions);
    const total = Number(totalRow?.value ?? 0);

    const data = await Promise.all(rows.map((row: any) => this.toView(row)));

    return {
      data,
      total,
      page,
      pageSize,
      totalPages: Math.max(1, Math.ceil(total / pageSize)),
    };
  }

  async create(input: { tenantId: string; planId: string; billingMode?: string }) {
    // `billingMode` is accepted (and DTO-validated) for forward compatibility with the
    // frontend contract, but `subscriptions` has no column for it yet — see report.
    const subscription = await this.subscriptionService.create({
      tenantId: input.tenantId,
      planId: input.planId,
    });
    await this.issueSnapshotFor(subscription);
    return this.toView(subscription);
  }

  async updatePlan(id: string, planId: string) {
    await this.findOrThrow(id);
    const subscription = await this.subscriptionService.updatePlan(id, planId);
    await this.issueSnapshotFor(subscription);
    return this.toView(subscription);
  }

  /**
   * Cancellation is "at period end" (matches the existing `cancelAtPeriodEnd`
   * semantics already implemented in SubscriptionService) — it flips a flag but does
   * not change `status` or revoke access before the current period runs out, so no
   * new entitlement snapshot is issued here (nothing about the tenant's *current*
   * entitlement has changed). A new snapshot will naturally be issued whenever the
   * subscription's status is actually changed later (e.g. by the eventual
   * expiry-driven `setStatus` call).
   */
  async cancel(id: string) {
    await this.findOrThrow(id);
    const subscription = await this.subscriptionService.cancelAtPeriodEnd(id);
    return this.toView(subscription);
  }

  /**
   * Not exposed on its own route by the frontend today, but used by
   * CentralTenantController's status-update path (`subscriptionStatus` has no
   * column of its own — see central-admin.mappers.ts) and provided here so that
   * path also re-issues a snapshot after a real status change.
   */
  async setStatus(id: string, status: string) {
    await this.findOrThrow(id);
    const subscription = await this.subscriptionService.setStatus(id, status);
    await this.issueSnapshotFor(subscription);
    return this.toView(subscription);
  }

  /** Raw current-subscription lookup for a tenant (no view mapping) — used by CentralTenantController. */
  async findCurrentForTenant(tenantId: string) {
    return this.subscriptionService.getCurrentForTenant(tenantId);
  }

  private async issueSnapshotFor(subscription: schema.Subscription) {
    const plan = await this.planService.findRawById(subscription.planId);
    const moduleEntitlements = Object.keys(ALL_MODULES).map((key) => ({
      moduleId: key,
      entitled: plan.features.includes(key),
    }));

    const [{ value: existingSnapshotCount }] = await this.db
      .select({ value: count() })
      .from(schema.entitlementSnapshots)
      .where(eq(schema.entitlementSnapshots.tenantId, subscription.tenantId));

    return this.entitlementService.issueSnapshot(subscription.tenantId, subscription, plan, moduleEntitlements, {
      revision: Number(existingSnapshotCount ?? 0) + 1,
    });
  }

  private async findOrThrow(id: string) {
    const subscription = await this.subscriptionService.findById(id);
    if (!subscription) {
      throw new NotFoundException(`Subscription ${id} not found`);
    }
    return subscription;
  }

  private async toView(subscription: any) {
    const [tenant] = await this.db.select().from(schema.tenants).where(eq(schema.tenants.id, subscription.tenantId)).limit(1);
    const [plan] = await this.db.select().from(schema.plans).where(eq(schema.plans.id, subscription.planId)).limit(1);

    return {
      id: subscription.id,
      tenantId: subscription.tenantId,
      tenantName: tenant?.name,
      planId: subscription.planId,
      planName: plan?.name,
      status: dbSubscriptionStatusToFrontend(subscription.status),
      trialEndsAt: subscription.trialEnd ?? null,
      currentPeriodStart: subscription.currentPeriodStart,
      currentPeriodEnd: subscription.currentPeriodEnd,
      // No separate "valid until" column distinct from the current period end.
      validUntil: subscription.currentPeriodEnd,
      cancelAtPeriodEnd: subscription.cancelAtPeriodEnd,
      billingMode: 'MANUAL', // no backing column yet — see report
      notes: null, // no backing column
      createdAt: subscription.createdAt,
      updatedAt: subscription.updatedAt,
    };
  }
}
