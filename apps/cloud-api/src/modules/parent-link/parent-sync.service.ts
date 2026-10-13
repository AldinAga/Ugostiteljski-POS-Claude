import { Inject, Injectable, Logger, Optional } from '@nestjs/common';
import { eq, sql } from 'drizzle-orm';
import * as schema from '../../database/schema';
import { ParentLinkClient, type ParentChange } from './parent-link.client';
import { ParentRequestError, ParentUnavailableError } from './parent-link.errors';
import { TenantProvisioningService } from './tenant-provisioning.service';

export const PARENT_PRODUCT = 'pos';
/** Bound one poll so a long backlog cannot hold a worker request open indefinitely. */
const MAX_PAGES_PER_RUN = 20;

export interface FeedSyncResult {
  configured: boolean;
  processed: number;
}
export interface LicenceSweepResult {
  configured: boolean;
  refreshed: number;
  failed: number;
}

/**
 * Follows the parent's change feed and keeps `tenant_licence_state` current.
 *
 * Two rules carry the whole design:
 *  - the cursor moves past a feed row only after that row was handled, so a failure leaves it
 *    ahead of the cursor and the next poll retries it (the handlers are idempotent);
 *  - when the parent cannot answer, stored state is left alone. The grace window is read from
 *    that state, so overwriting it with a guess would turn an outage into a lock or an unlock.
 */
@Injectable()
export class ParentSyncService {
  private readonly logger = new Logger(ParentSyncService.name);
  private warnedUnconfigured = false;

  constructor(
    @Inject('DRIZZLE_DB') private readonly db: any,
    @Optional() private readonly parent: ParentLinkClient | null,
    private readonly provisioning: TenantProvisioningService
  ) {}

  isConfigured(): boolean {
    return this.parent != null;
  }

  async syncFeed(): Promise<FeedSyncResult> {
    if (!this.parent) return this.noteUnconfigured({ configured: false, processed: 0 });

    let cursor = await this.readCursor();
    let processed = 0;
    for (let page = 0; page < MAX_PAGES_PER_RUN; page++) {
      const { changes, nextSince } = await this.parent.changes(cursor);
      for (const change of [...changes].sort((a, b) => a.seq - b.seq)) {
        await this.handle(change);
        // Only now is the row done; a throw above leaves the cursor before it.
        await this.advanceCursor(change.seq);
        cursor = Math.max(cursor, change.seq);
        processed++;
      }
      if (nextSince > cursor) {
        await this.advanceCursor(nextSince);
        cursor = nextSince;
      }
      if (changes.length === 0) break;
    }
    return { configured: true, processed };
  }

  /**
   * Ask the parent for the restaurant's licence and store the verdict. `subscriptionId` is
   * needed only the first time (when no row exists yet); afterwards the stored one is kept.
   * Throws ParentUnavailableError WITHOUT touching the stored row.
   */
  async refreshLicence(tenantId: string, subscriptionId?: string): Promise<void> {
    if (!this.parent) {
      this.noteUnconfigured(undefined);
      return;
    }
    const [existing] = await this.db
      .select({ subscriptionId: schema.tenantLicenceState.subscriptionId })
      .from(schema.tenantLicenceState)
      .where(eq(schema.tenantLicenceState.tenantId, tenantId))
      .limit(1);
    const subId = subscriptionId ?? existing?.subscriptionId;
    if (!subId) throw new Error(`Restoran ${tenantId} nema poznatu pretplatu`);

    const verdict = await this.parent.checkLicence(tenantId);

    const values = {
      subscriptionId: subId,
      status: verdict.status,
      subscriptionStatus: verdict.subscriptionStatus ?? null,
      modules: verdict.modules,
      limits: verdict.limits,
      currentPeriodEnd: verdict.currentPeriodEnd ? new Date(verdict.currentPeriodEnd) : null,
      graceUntil: verdict.graceUntil ? new Date(verdict.graceUntil) : null,
      checkedAt: new Date(),
    };
    await this.db
      .insert(schema.tenantLicenceState)
      .values({ tenantId, ...values })
      .onConflictDoUpdate({ target: schema.tenantLicenceState.tenantId, set: values });
  }

  /** Hourly sweep: catches licences that lapse by date, which produce no feed row. */
  async refreshAllLicences(): Promise<LicenceSweepResult> {
    if (!this.parent) return this.noteUnconfigured({ configured: false, refreshed: 0, failed: 0 });

    const rows: Array<{ tenantId: string; subscriptionId: string }> = await this.db
      .select({
        tenantId: schema.tenantLicenceState.tenantId,
        subscriptionId: schema.tenantLicenceState.subscriptionId,
      })
      .from(schema.tenantLicenceState);
    let refreshed = 0;
    let failed = 0;
    for (const row of rows) {
      try {
        await this.refreshLicence(row.tenantId, row.subscriptionId);
        refreshed++;
      } catch (e) {
        // An outage ends the sweep (every remaining call would fail the same way) and fails
        // the job so it is visible; a refusal about one restaurant must not stop the others.
        if (e instanceof ParentUnavailableError) throw e;
        failed++;
        const code = e instanceof ParentRequestError ? e.code : (e as Error).message;
        this.logger.warn(`Provera licence za restoran ${row.tenantId} nije uspela: ${code}`);
      }
    }
    return { configured: true, refreshed, failed };
  }

  private async handle(change: ParentChange): Promise<void> {
    if (change.kind === 'created') {
      await this.provisioning.provision(change.clientId, change.subscriptionId);
      await this.refreshLicence(change.clientId, change.subscriptionId);
      return;
    }
    const known = await this.tenantExists(change.clientId);
    if (!known) {
      if (change.kind === 'cancelled') {
        // Nothing here to cancel; skipping is correct, but say so rather than vanish.
        this.logger.warn(
          `Otkazana pretplata ${change.subscriptionId}: restoran ${change.clientId} ne postoji, preskačem`
        );
        return;
      }
      // An update for a restaurant we never saw created: heal by provisioning it now.
      await this.provisioning.provision(change.clientId, change.subscriptionId);
    }
    await this.refreshLicence(change.clientId, change.subscriptionId);
  }

  private async tenantExists(id: string): Promise<boolean> {
    const rows = await this.db
      .select({ id: schema.tenants.id })
      .from(schema.tenants)
      .where(eq(schema.tenants.id, id))
      .limit(1);
    return rows.length > 0;
  }

  private async readCursor(): Promise<number> {
    const [row] = await this.db
      .select({ since: schema.parentFeedCursor.since })
      .from(schema.parentFeedCursor)
      .where(eq(schema.parentFeedCursor.product, PARENT_PRODUCT))
      .limit(1);
    return row?.since ?? 0;
  }

  /** Monotone: two workers can never move the cursor backwards. */
  private async advanceCursor(since: number): Promise<void> {
    await this.db
      .insert(schema.parentFeedCursor)
      .values({ product: PARENT_PRODUCT, since })
      .onConflictDoUpdate({
        target: schema.parentFeedCursor.product,
        set: {
          since: sql`GREATEST(${schema.parentFeedCursor.since}, excluded.since)`,
          updatedAt: new Date(),
        },
      });
  }

  private noteUnconfigured<T>(result: T): T {
    if (!this.warnedUnconfigured) {
      this.warnedUnconfigured = true;
      this.logger.warn(
        'veza sa Centralnim adminom nije podešena (CENTRAL_ADMIN_URL / CENTRAL_ADMIN_SERVICE_TOKEN); ništa se ne sinhronizuje'
      );
    }
    return result;
  }
}
