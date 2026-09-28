import { Inject, Injectable, NotFoundException } from '@nestjs/common';
import * as schema from '../../database/schema';
import { count, desc, eq, ilike, or, sql } from 'drizzle-orm';
import { ALL_MODULES } from '@pos/module-registry';
import { SubscriptionService } from '../subscription/subscription.service';
import { EntitlementService } from '../subscription/entitlement.service';
import { CentralPlanService } from './central-plan.service';
import { entitledModuleKeys } from '../subscription/plan-features';
import { dbSubscriptionStatusToFrontend } from './central-admin.mappers';

/** Postgres `unique_violation` — same convention as CatalogService/OrderService. */
const PG_UNIQUE_VIOLATION = '23505';

/**
 * How many times issueSnapshotFor re-derives the next revision after losing a race to a
 * concurrent mutation for the same tenant. Each retry re-reads MAX(revision), so it only
 * needs to cover simultaneous writers, not a long queue.
 */
const REVISION_CONFLICT_MAX_ATTEMPTS = 4;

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
    private readonly entitlementService: EntitlementService
  ) {}

  /**
   * `/central/subscriptions?q=`. Tenant and plan display names come from real LEFT
   * JOINs in the page query — this used to be two per-row lookups inside `toView`,
   * i.e. 2 x pageSize extra single-row queries (400 at the DTO's max pageSize of
   * 200); it is now two statements total (the page and its COUNT). Those same joins
   * are what let `q` filter on tenant/plan name in the database over the WHOLE
   * table, so a match on a later page is found from page 1 and the envelope's
   * `total`/`totalPages` describe the filtered set.
   */
  async list(params: { page?: number; pageSize?: number; q?: string } = {}) {
    const page = Math.max(params.page ?? 1, 1);
    const pageSize = Math.min(Math.max(params.pageSize ?? 50, 1), 200);
    const offset = (page - 1) * pageSize;

    const predicate = params.q
      ? or(ilike(schema.tenants.name, `%${params.q}%`), ilike(schema.plans.name, `%${params.q}%`))
      : undefined;

    const rows = await this.db
      .select({
        subscription: schema.subscriptions,
        tenantName: schema.tenants.name,
        planName: schema.plans.name,
      })
      .from(schema.subscriptions)
      .leftJoin(schema.tenants, eq(schema.tenants.id, schema.subscriptions.tenantId))
      .leftJoin(schema.plans, eq(schema.plans.id, schema.subscriptions.planId))
      .where(predicate)
      .orderBy(desc(schema.subscriptions.createdAt))
      .limit(pageSize)
      .offset(offset);

    // Same joins + predicate as the page query, so `total` describes exactly the set
    // the table is paging through.
    const [totalRow] = await this.db
      .select({ value: count() })
      .from(schema.subscriptions)
      .leftJoin(schema.tenants, eq(schema.tenants.id, schema.subscriptions.tenantId))
      .leftJoin(schema.plans, eq(schema.plans.id, schema.subscriptions.planId))
      .where(predicate);
    const total = Number(totalRow?.value ?? 0);

    const data = rows.map((row: any) =>
      this.buildView(row.subscription, row.tenantName ?? undefined, row.planName ?? undefined)
    );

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

  /** "Produži" — extends the current period and re-issues a snapshot, since renewal can flip status back to active. */
  async renew(id: string, periodEnd: Date) {
    await this.findOrThrow(id);
    const subscription = await this.subscriptionService.renewPeriod(id, periodEnd);
    await this.issueSnapshotFor(subscription);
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

  /**
   * Re-signs the tenant's current subscription against its plan as it is now. Used by demo
   * reset: a snapshot issued before a plan/entitlement fix (or before the plan changed)
   * would otherwise survive the reset and keep 403-ing every request.
   */
  async reissueSnapshotForTenant(tenantId: string) {
    const subscription = await this.subscriptionService.getCurrentForTenant(tenantId);
    if (!subscription) throw new NotFoundException(`Tenant ${tenantId} has no subscription`);
    return this.issueSnapshotFor(subscription);
  }

  /** Raw current-subscription lookup for a tenant (no view mapping) — used by CentralTenantController. */
  async findCurrentForTenant(tenantId: string) {
    return this.subscriptionService.getCurrentForTenant(tenantId);
  }

  /**
   * Issues the next signed entitlement snapshot for `subscription`'s tenant.
   *
   * Revision allocation is MAX(revision)+1 rather than COUNT()+1: COUNT is only equal to the
   * highest revision when no snapshot row was ever removed, and — more importantly — it says
   * nothing about what revisions are actually taken. Neither read is transactional with the
   * INSERT that EntitlementService.issueSnapshot performs (that method owns its own write and
   * takes no tx handle), so two concurrent mutations for the same tenant can still both read
   * the same MAX and try to claim the same revision.
   *
   * The authoritative guard is therefore the database: migration 0015 adds a UNIQUE index on
   * `(tenant_id, (payload->>'revision')::int)`, which makes the second writer fail with a
   * unique violation (23505) instead of silently producing two distinct signed snapshots
   * sharing one revision number. That loser is retried here with a freshly re-read MAX, so the
   * caller still gets a snapshot — just the next revision up.
   */
  private async issueSnapshotFor(subscription: schema.Subscription) {
    const plan = await this.planService.findRawById(subscription.planId);
    // findRawById already normalized `features`; entitledModuleKeys adds the core modules
    // (identity & co.) that no plan may withhold — without identity even /auth/me 403s.
    const entitled = new Set<string>(entitledModuleKeys(plan.features));
    const moduleEntitlements = Object.keys(ALL_MODULES).map((key) => ({
      moduleId: key,
      entitled: entitled.has(key),
    }));

    let lastError: any;
    for (let attempt = 0; attempt < REVISION_CONFLICT_MAX_ATTEMPTS; attempt++) {
      const revision = await this.nextRevisionFor(subscription.tenantId);
      try {
        return await this.entitlementService.issueSnapshot(
          subscription.tenantId,
          subscription,
          plan,
          moduleEntitlements,
          { revision }
        );
      } catch (error) {
        if (!this.isUniqueViolation(error)) throw error;
        lastError = error;
      }
    }
    throw lastError;
  }

  /** Highest revision already issued for this tenant, +1. Reads the revision out of the snapshot payload (there is no revision column). */
  private async nextRevisionFor(tenantId: string): Promise<number> {
    const [row] = await this.db
      .select({
        value: sql<number>`coalesce(max((${schema.entitlementSnapshots.payload} ->> 'revision')::int), 0)`,
      })
      .from(schema.entitlementSnapshots)
      .where(eq(schema.entitlementSnapshots.tenantId, tenantId));

    return Number(row?.value ?? 0) + 1;
  }

  private isUniqueViolation(err: any): boolean {
    if (!err || typeof err !== 'object') return false;
    return err.code === PG_UNIQUE_VIOLATION || (err.cause as any)?.code === PG_UNIQUE_VIOLATION;
  }

  private async findOrThrow(id: string) {
    const subscription = await this.subscriptionService.findById(id);
    if (!subscription) {
      throw new NotFoundException(`Subscription ${id} not found`);
    }
    return subscription;
  }

  /**
   * Single-row view used by the mutation paths (create/updatePlan/cancel/setStatus),
   * which each return exactly one subscription. `list` does NOT go through here — it
   * joins the same two names in its page query instead (see `list`).
   */
  private async toView(subscription: any) {
    const [tenant] = await this.db
      .select()
      .from(schema.tenants)
      .where(eq(schema.tenants.id, subscription.tenantId))
      .limit(1);
    const [plan] = await this.db
      .select()
      .from(schema.plans)
      .where(eq(schema.plans.id, subscription.planId))
      .limit(1);

    return this.buildView(subscription, tenant?.name, plan?.name);
  }

  /** Pure row -> `Subscription` mapping; the display names are supplied by the caller. */
  private buildView(subscription: any, tenantName?: string, planName?: string) {
    return {
      id: subscription.id,
      tenantId: subscription.tenantId,
      tenantName,
      planId: subscription.planId,
      planName,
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
