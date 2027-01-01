import { Inject, Injectable, Logger, Optional } from '@nestjs/common';
import { eq, inArray, notInArray, sql } from 'drizzle-orm';
import * as schema from '../../database/schema';
import { ParentLinkClient, type ParentChange } from './parent-link.client';
import {
  ParentLicenceUnknownError,
  ParentRequestError,
  ParentUnavailableError,
} from './parent-link.errors';
import {
  BLOCKED_SUBSCRIPTION_STATUSES,
  PAID_PERIOD_SUBSCRIPTION_STATUSES,
  resolveLicence,
} from '../licence/licence-state.service';
import { TenantProvisioningService } from './tenant-provisioning.service';

export const PARENT_PRODUCT = 'pos';
/** Bound one poll so a long backlog cannot hold a worker request open indefinitely. */
const MAX_PAGES_PER_RUN = 20;

// Match JavaScript String.trim() in resolveLicence; SQL's default trim removes spaces only.
const SUBSCRIPTION_TRIM_CHARS =
  '\u0009\u000a\u000b\u000c\u000d\u0020\u00a0\u1680\u2000\u2001\u2002\u2003\u2004\u2005\u2006\u2007\u2008\u2009\u200a\u2028\u2029\u202f\u205f\u3000\ufeff';

/** Permanent failures before a feed row is given up on (transient ones never count). */
export const MAX_STUCK_ATTEMPTS = 5;

export interface FeedSyncResult {
  configured: boolean;
  processed: number;
  /** Rows skipped in this run after MAX_STUCK_ATTEMPTS permanent failures. */
  skipped?: number;
  /** Set when a row failed permanently and is still blocking the feed (not yet skipped). */
  stuck?: { seq: number; clientId: string; kind: string; attempts: number; code: string };
}
export interface LicenceSweepResult {
  configured: boolean;
  refreshed: number;
  failed: number;
  /** HTTP status of the last 403 in the sweep, so the worker's error can name it. */
  lastStatus?: number;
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
    // Explicit token: a union type is emitted as `Object` by emitDecoratorMetadata, so without
    // @Inject Nest would look up the wrong provider and @Optional() would inject undefined.
    @Optional() @Inject(ParentLinkClient) private readonly parent: ParentLinkClient | null,
    private readonly provisioning: TenantProvisioningService
  ) {}

  isConfigured(): boolean {
    return this.parent != null;
  }

  async syncFeed(): Promise<FeedSyncResult> {
    if (!this.parent) return this.noteUnconfigured({ configured: false, processed: 0 });

    let cursor = await this.readCursor();
    let processed = 0;
    let skipped = 0;
    for (let page = 0; page < MAX_PAGES_PER_RUN; page++) {
      const { changes, nextSince } = await this.parent.changes(cursor);
      for (const change of [...changes].sort((a, b) => a.seq - b.seq)) {
        try {
          await this.handle(change);
        } catch (e) {
          // Anything not provably permanent is transient: the parent cannot answer right now
          // (outage, 429, 401/403 from a rotated token), or the database hiccuped (deadlock,
          // reset). Never skip and never count: skipping a good row because of a bad minute
          // loses a restaurant. The same row is retried on the next poll.
          if (!isPermanentFailure(e)) {
            if (e instanceof ParentRequestError) {
              throw new ParentUnavailableError(
                `Centralni admin je odbio zahtev za red feeda (HTTP ${e.status}, ${e.code}); pokušaće se ponovo`
              );
            }
            throw e;
          }
          // Permanent (the parent says the request itself is wrong, or a constraint/data rule
          // rejected it): retrying forever would block every later subscription, so count it
          // and give up after a few tries.
          const outcome = await this.recordPermanentFailure(change, e);
          if (outcome.skipped) {
            skipped++;
            cursor = Math.max(cursor, change.seq);
            continue;
          }
          return { configured: true, processed, skipped, stuck: outcome.stuck };
        }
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
    return { configured: true, processed, skipped };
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
    // Every path into the parent passes here (feed events as well as the hourly sweep), so the
    // demo guard lives here too: a demo restaurant's licence is local (demo-licence.ts) and the
    // parent has never heard of it -- asking would overwrite that licence and lock the demo.
    const [tenant] = await this.db
      .select({ isDemo: schema.tenants.isDemo })
      .from(schema.tenants)
      .where(eq(schema.tenants.id, tenantId))
      .limit(1);
    if (tenant?.isDemo) {
      this.logger.debug(`Restoran ${tenantId} je demo; licenca je lokalna, roditelj se ne pita`);
      return;
    }
    const [existing] = await this.db
      .select({ subscriptionId: schema.tenantLicenceState.subscriptionId })
      .from(schema.tenantLicenceState)
      .where(eq(schema.tenantLicenceState.tenantId, tenantId))
      .limit(1);
    const subId = subscriptionId ?? existing?.subscriptionId;
    if (!subId) throw new Error(`Restoran ${tenantId} nema poznatu pretplatu`);

    // checked_at is when the parent was ASKED, not when the answer arrived: a slow older answer
    // must not overwrite a newer one that overtook it.
    const askedAt = new Date();
    const verdict = await this.parent.checkLicence(tenantId);

    const values = {
      subscriptionId: subId,
      status: verdict.status,
      subscriptionStatus: verdict.subscriptionStatus ?? null,
      modules: verdict.modules,
      limits: verdict.limits,
      currentPeriodEnd: this.parseDate(tenantId, 'currentPeriodEnd', verdict.currentPeriodEnd),
      graceUntil: this.parseDate(tenantId, 'graceUntil', verdict.graceUntil),
      checkedAt: askedAt,
    };
    const { state, lockedSince } = resolveLicence(values, askedAt);
    const locked = state === 'EXPIRED' || state === 'NONE';
    const prior = schema.tenantLicenceState;
    const priorSubscription = sql<string>`lower(btrim(coalesce(${prior.subscriptionStatus}, ''), ${SUBSCRIPTION_TRIM_CHARS}))`;
    const incomingCutoff = lockedSince ? sql`excluded.grace_until` : sql`null`;
    // Only a previously entitled row can establish a cutoff. Keep the earliest deadline
    // throughout a lock, including when the parent shortens grace in an active verdict.
    await this.db
      .insert(prior)
      .values({ tenantId, ...values, blockedSince: null })
      .onConflictDoUpdate({
        target: prior.tenantId,
        set: {
          ...values,
          blockedSince: locked
            ? sql`case
                when ${prior.status} = 'active'
                  and ${prior.graceUntil} is not null
                  and ${notInArray(priorSubscription, BLOCKED_SUBSCRIPTION_STATUSES)}
                  and (${prior.graceUntil} >= excluded.checked_at
                    or ${inArray(priorSubscription, PAID_PERIOD_SUBSCRIPTION_STATUSES)})
                then least(${prior.blockedSince}, excluded.checked_at, ${prior.graceUntil}, ${incomingCutoff})
                when ${prior.blockedSince} is not null
                then least(${prior.blockedSince}, ${incomingCutoff})
              end`
            : null,
        },
        setWhere: sql`${prior.checkedAt} is null or ${prior.checkedAt} <= excluded.checked_at`,
      });
  }

  /**
   * An unparseable date from the parent would become an Invalid Date and make the insert throw
   * a RangeError, which would also keep a suspension from being applied. Active verdicts with a
   * bad date are rejected earlier (client); for the other statuses the date is not needed to
   * apply the verdict, so it is stored as null and the problem is logged loudly.
   */
  private parseDate(tenantId: string, field: string, raw?: string | null): Date | null {
    if (!raw) return null;
    const d = new Date(raw);
    if (Number.isNaN(d.getTime())) {
      this.logger.error(
        `Centralni admin je vratio neispravan datum (${field}) za restoran ${tenantId}; čuva se bez datuma`
      );
      return null;
    }
    return d;
  }

  /** Hourly sweep: catches licences that lapse by date, which produce no feed row. */
  async refreshAllLicences(): Promise<LicenceSweepResult> {
    if (!this.parent) return this.noteUnconfigured({ configured: false, refreshed: 0, failed: 0 });

    const rows: Array<{ tenantId: string; subscriptionId: string }> = await this.db
      .select({
        tenantId: schema.tenantLicenceState.tenantId,
        subscriptionId: schema.tenantLicenceState.subscriptionId,
      })
      .from(schema.tenantLicenceState)
      // Demo restaurants carry a local licence from the seed (demo-tenant/demo-licence.ts) and
      // do not exist at the parent; asking about them would lock every demo.
      .innerJoin(schema.tenants, eq(schema.tenants.id, schema.tenantLicenceState.tenantId))
      .where(eq(schema.tenants.isDemo, false));
    let refreshed = 0;
    let failed = 0;
    let lastStatus: number | undefined;
    for (const row of rows) {
      try {
        await this.refreshLicence(row.tenantId, row.subscriptionId);
        refreshed++;
      } catch (e) {
        // An outage ends the sweep (every remaining call would fail the same way) and fails
        // the job so it is visible; a refusal about one restaurant must not stop the others.
        if (e instanceof ParentUnavailableError) throw e;
        // 401/429 are about our credentials or rate, not this restaurant: a rotated or revoked
        // token would otherwise report "200, N failed" and look like a finished sweep. A 403 is
        // not in that set on purpose: the parent never documents it for a token, so it is read
        // as a refusal about this one restaurant and must not stop the restaurants behind it
        // (their graceUntil would lapse and lock them).
        if (e instanceof ParentRequestError && (e.status === 401 || e.status === 429)) {
          throw new ParentUnavailableError(
            e.status === 429
              ? `Centralni admin ograničava brzinu zahteva (HTTP 429, ${e.code}); sweep se ponavlja kasnije`
              : `Centralni admin je odbio zahtev (HTTP ${e.status}, ${e.code}); proveriti servisni token`
          );
        }
        failed++;
        // "Cannot tell" (ParentLicenceUnknownError) lands here too: counted as failed, stored
        // state untouched, next restaurant.
        const code = e instanceof ParentRequestError ? e.code : (e as Error).message;
        const msg = `Provera licence za restoran ${row.tenantId} nije uspela: ${code}`;
        // A 403 is an alarm (revoked or mis-scoped token looks exactly like this), a 404 or a bad
        // date is one broken restaurant: only the former is logged at error level.
        if (e instanceof ParentRequestError && e.status === 403) {
          lastStatus = e.status;
          this.logger.error(`${msg} (HTTP 403)`);
        } else {
          this.logger.warn(msg);
        }
      }
    }
    // A revoked token can show up as a 403 on every restaurant (see above: 403 is per-restaurant
    // on purpose). If nothing at all succeeded, that is an outage of the link, not N bad
    // restaurants: answering 200 would let the worker record a finished sweep. One 403 among
    // successes stays a normal result with failed=1. The feed (changes()) reads 403 the other way
    // round -- it has no restaurant to blame, so there it is ParentUnavailableError.
    if (refreshed === 0 && failed > 0) {
      throw new ParentUnavailableError(
        `Nijedna provera licence nije uspela (${failed} neuspelih${lastStatus ? `, HTTP ${lastStatus}` : ''}); proveriti vezu i servisni token`
      );
    }
    return { configured: true, refreshed, failed, ...(lastStatus ? { lastStatus } : {}) };
  }

  /**
   * refreshLicence for a feed row. When the parent answers "cannot tell" the row is still
   * handled: the restaurant exists (provisioned just before), its stored licence is untouched
   * (a freshly provisioned one has status NULL, so it stays locked rather than guessed open),
   * and the hourly sweep asks again. Retrying here would only hold up every later row.
   */
  private async refreshForRow(change: ParentChange): Promise<void> {
    try {
      await this.refreshLicence(change.clientId, change.subscriptionId);
    } catch (e) {
      if (!(e instanceof ParentLicenceUnknownError)) throw e;
      this.logger.warn(
        `Centralni admin ne može da potvrdi licencu restorana ${change.clientId} (seq=${change.seq}); stanje se ne menja, sledeća provera je u satnom prolazu`
      );
    }
  }

  private async handle(change: ParentChange): Promise<void> {
    if (change.kind === 'created') {
      await this.provisioning.provision(change.clientId, change.subscriptionId);
      await this.refreshForRow(change);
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
    await this.refreshForRow(change);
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

  /**
   * Count one permanent failure of this row; on the MAX_STUCK_ATTEMPTS-th consecutive one,
   * record it in parent_feed_skipped and move the cursor past it. The counter is one statement
   * (reset when the row changes), so racing workers cannot both think they are on attempt 1.
   */
  private async recordPermanentFailure(
    change: ParentChange,
    error: unknown
  ): Promise<{ skipped: true } | { skipped: false; stuck: NonNullable<FeedSyncResult['stuck']> }> {
    const code = errorCode(error);
    const message = ((error as Error)?.message ?? String(error)).slice(0, 500);
    const lastError = `${code}: ${message}`;
    const [row] = await this.db
      .insert(schema.parentFeedCursor)
      .values({
        product: PARENT_PRODUCT,
        since: 0,
        stuckSeq: change.seq,
        stuckAttempts: 1,
        lastError,
      })
      .onConflictDoUpdate({
        target: schema.parentFeedCursor.product,
        set: {
          stuckAttempts: sql`case when ${schema.parentFeedCursor.stuckSeq} = ${change.seq} then ${schema.parentFeedCursor.stuckAttempts} + 1 else 1 end`,
          stuckSeq: change.seq,
          lastError,
          updatedAt: new Date(),
        },
      })
      .returning({ attempts: schema.parentFeedCursor.stuckAttempts });
    const attempts: number = row.attempts;

    this.logger.error(
      `Red feeda nije obrađen (seq=${change.seq}, klijent=${change.clientId}, vrsta=${change.kind}, kod=${code}), pokušaj ${attempts}/${MAX_STUCK_ATTEMPTS}: ${message}`
    );
    if (attempts < MAX_STUCK_ATTEMPTS) {
      return {
        skipped: false,
        stuck: { seq: change.seq, clientId: change.clientId, kind: change.kind, attempts, code },
      };
    }

    await this.db.transaction(async (tx: any) => {
      await tx
        .insert(schema.parentFeedSkipped)
        .values({
          seq: change.seq,
          clientId: change.clientId,
          subscriptionId: change.subscriptionId,
          kind: change.kind,
          code,
          message,
        })
        .onConflictDoNothing({ target: schema.parentFeedSkipped.seq });
      await this.advanceCursor(change.seq, tx);
    });
    this.logger.error(
      `red feeda preskočen posle ${MAX_STUCK_ATTEMPTS} pokušaja (seq=${change.seq}, klijent=${change.clientId}, vrsta=${change.kind}, kod=${code}); ručno proveriti parent_feed_skipped`
    );
    return { skipped: true };
  }

  /** Monotone: two workers can never move the cursor backwards. Clears the stuck marker. */
  private async advanceCursor(since: number, executor: any = this.db): Promise<void> {
    await executor
      .insert(schema.parentFeedCursor)
      .values({ product: PARENT_PRODUCT, since })
      .onConflictDoUpdate({
        target: schema.parentFeedCursor.product,
        set: {
          since: sql`GREATEST(${schema.parentFeedCursor.since}, excluded.since)`,
          stuckSeq: null,
          stuckAttempts: 0,
          lastError: null,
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

/** Statuses where the parent says the request itself is wrong; retrying cannot change that. */
const PERMANENT_PARENT_STATUSES = new Set([400, 404, 409, 422]);

/** The Postgres SQLSTATE of a DB error (drizzle wraps the driver error in `cause`). */
function sqlState(e: unknown): string | undefined {
  const err = e as { code?: unknown; cause?: { code?: unknown } };
  if (typeof err?.code === 'string') return err.code;
  if (typeof err?.cause?.code === 'string') return err.cause.code;
  return undefined;
}

/**
 * Permanent means the same input will fail the same way: the parent refused it with 400/404/409/422,
 * or Postgres rejected it with class 22 (data exception) or 23 (integrity constraint). Everything
 * else -- 429, 401/403, 5xx, network errors, deadlocks (40P01), connection resets -- is transient.
 */
function isPermanentFailure(e: unknown): boolean {
  if (e instanceof ParentRequestError) return PERMANENT_PARENT_STATUSES.has(e.status);
  if (e instanceof ParentUnavailableError) return false;
  const state = sqlState(e);
  return state !== undefined && /^(22|23)[0-9A-Z]{3}$/.test(state);
}

/** ParentRequestError code, a Postgres SQLSTATE, or the error class as a last resort. */
function errorCode(e: unknown): string {
  if (e instanceof ParentRequestError) return e.code;
  return sqlState(e) ?? (e as { name?: string })?.name ?? 'unknown';
}
