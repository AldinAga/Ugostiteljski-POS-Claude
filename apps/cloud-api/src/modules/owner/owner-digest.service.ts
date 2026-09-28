import { Inject, Injectable, Logger } from '@nestjs/common';
import { and, eq, inArray } from 'drizzle-orm';
import { NodePgDatabase } from 'drizzle-orm/node-postgres';
import * as schema from '../../database/schema';
import { DRIZZLE_DB } from '../../database/database.module';
import { entitledModuleKeys } from '../subscription/plan-features';
import { NotificationsService } from '../notifications/notifications.service';
import { OwnerRecipientsService } from '../notifications/owner-recipients.service';
import { OwnerService } from './owner.service';
import { isDailySummaryDue } from './daily-summary';

/**
 * Raises `sales.daily_summary` for every location whose local time is in its
 * 23:00 hour. Cross-tenant by nature (it is a job, not a request), but every
 * per-location query below is still scoped by that location's own tenantId.
 * Only tenants whose plan entitles `notifications` are considered: the owner
 * of a Free tenant must not get a Starter feature through the back door.
 * Idempotency comes from the rule engine: per-day dedupKey + 20h cooldown.
 */
@Injectable()
export class OwnerDigestService {
  private readonly logger = new Logger(OwnerDigestService.name);

  constructor(
    @Inject(DRIZZLE_DB) private readonly db: NodePgDatabase<typeof schema>,
    private readonly ownerService: OwnerService,
    private readonly notifications: NotificationsService,
    private readonly ownerRecipients: OwnerRecipientsService
  ) {}

  async raiseDue(now: Date = new Date()): Promise<{ raised: number; skipped: number }> {
    const subs = await this.db
      .select({ tenantId: schema.subscriptions.tenantId, features: schema.plans.features })
      .from(schema.subscriptions)
      .innerJoin(schema.plans, eq(schema.plans.id, schema.subscriptions.planId))
      .innerJoin(schema.tenants, eq(schema.tenants.id, schema.subscriptions.tenantId))
      .where(
        and(
          inArray(schema.subscriptions.status, ['active', 'trialing']),
          eq(schema.tenants.status, 'active')
        )
      );
    const tenantIds: string[] = [
      ...new Set<string>(
        subs
          .filter((s: any) => entitledModuleKeys(s.features).includes('notifications'))
          .map((s: any) => s.tenantId as string)
      ),
    ];
    if (tenantIds.length === 0) return { raised: 0, skipped: 0 };

    const locations = await this.db
      .select({
        id: schema.locations.id,
        name: schema.locations.name,
        tenantId: schema.locations.tenantId,
        timezone: schema.locations.timezone,
      })
      .from(schema.locations)
      .where(
        and(inArray(schema.locations.tenantId, tenantIds), eq(schema.locations.isActive, true))
      );

    let raised = 0;
    let skipped = 0;
    const recipientsByTenant = new Map<string, string[]>();
    for (const loc of locations) {
      const localDate = isDailySummaryDue(now, loc.timezone);
      if (!localDate) {
        skipped += 1;
        continue;
      }
      try {
        if (!recipientsByTenant.has(loc.tenantId)) {
          recipientsByTenant.set(loc.tenantId, await this.ownerRecipients.resolve(loc.tenantId));
        }
        const recipientEmployeeIds = recipientsByTenant.get(loc.tenantId)!;
        if (recipientEmployeeIds.length === 0) {
          skipped += 1;
          continue;
        }
        const stats = await this.ownerService.getDashboardStatsForRestaurant(loc.tenantId, loc.id);
        const revenue = new Intl.NumberFormat('sr-RS', { maximumFractionDigits: 0 }).format(
          stats.totalRevenue
        );
        await this.notifications.raiseEvent({
          tenantId: loc.tenantId,
          eventType: 'sales.daily_summary',
          dedupKey: `sales.daily_summary:${loc.id}:${localDate}`,
          locationId: loc.id,
          title: `Dnevni promet – ${loc.name}`,
          body: `Promet ${localDate}: ${revenue} RSD, ${stats.ordersToday} porudžbina`,
          payload: {
            localDate,
            // `revenue` (major-unit float) kept for backward compat with the
            // app's existing mapper (alertPresentation.ts treats it as
            // DashboardStats.totalRevenue, already major units). `revenueMinor`
            // is the integer *Minor convention this codebase otherwise uses
            // everywhere for money — see CLAUDE.md. `stats.totalRevenue` is
            // itself `Math.round(minor) / 100` (owner.service.ts
            // minorToMajor), so multiplying back by 100 recovers the exact
            // integer with no float drift.
            revenue: stats.totalRevenue,
            revenueMinor: Math.round(stats.totalRevenue * 100),
            orders: stats.ordersToday,
          },
          recipientEmployeeIds,
        });
        raised += 1;
      } catch (err) {
        skipped += 1;
        this.logger.warn(
          `daily summary for location ${loc.id} failed: ${err instanceof Error ? err.message : String(err)}`
        );
      }
    }
    return { raised, skipped };
  }
}
