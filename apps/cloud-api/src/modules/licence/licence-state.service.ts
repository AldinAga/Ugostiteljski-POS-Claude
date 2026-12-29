import { Inject, Injectable } from '@nestjs/common';
import { eq } from 'drizzle-orm';
import * as schema from '../../database/schema';

export type LicenceStateName = 'VALID' | 'GRACE' | 'EXPIRED' | 'NONE';

export type { LicenceReason } from './licence-reason';
import type { LicenceReason } from './licence-reason';

/** What guards downstream of LicenceGuard read from `request.licence`. */
export interface RequestLicence {
  state: LicenceStateName;
  modules: ReadonlySet<string>;
  limits: Record<string, number | null>;
  /** Set exactly when state is EXPIRED. */
  reason?: LicenceReason;
  /** true only for a genuine expiry (reason 'expired'); see resolveLicence. */
  lapsedReadable?: boolean;
  /**
   * true when state NONE is the parent's own verdict ('none'), not a missing row. Central Admin
   * sends a cancelled subscription as 'none', so this is the only way to tell a cancelled
   * restaurant (may still settle open bills) from one that was never licensed.
   */
  parentNone?: boolean;
  /**
   * Server time the lock began, set with state EXPIRED. The earlier of the cloud's own record of
   * when it first saw the lock and the end of the grace window. Undefined = unknown: refuse.
   */
  lockedSince?: Date;
}

const EMPTY: RequestLicence = { state: 'NONE', modules: new Set(), limits: {} };

interface LicenceRow {
  status: string | null;
  modules: unknown;
  limits: unknown;
  currentPeriodEnd: Date | null;
  graceUntil: Date | null;
  /** The parent's subscription verdict ('cancelled', 'canceled', ...). Only read once the row is expired. */
  subscriptionStatus?: string | null;
  blockedSince?: Date | null;
}

/**
 * What an expired row is really: the sync stores a cancelled or revoked subscription as
 * status 'expired' plus subscription_status, so the reason lives in the second column. 'canceled'
 * (American spelling, the old enum) is a cancellation too.
 */
const PAID_PERIOD_SUBSCRIPTION = new Set(['', 'trial', 'trialing', 'active', 'past_due']);

/**
 * The subscription verdict as a lock reason, or null when it is a normal paid-period value.
 * Central Admin does NOT currently send cancelled/revoked here (a cancelled subscription arrives
 * as status 'none'), so those branches are defensive: should the parent ever send them, they lock.
 */
function subscriptionLock(row: LicenceRow): LicenceReason | null {
  const sub = (row.subscriptionStatus ?? '').trim().toLowerCase();
  if (sub === 'cancelled' || sub === 'canceled') return 'cancelled';
  if (sub === 'revoked') return 'revoked';
  if (sub === 'suspended') return 'suspended';
  return PAID_PERIOD_SUBSCRIPTION.has(sub) ? null : 'unknown';
}

/** Why an expired row is locked: only a normal paid-period subscription is a genuine expiry. */
function expiredReason(row: LicenceRow): LicenceReason {
  return subscriptionLock(row) ?? 'expired';
}

/**
 * Turns the stored copy of the parent's verdict into a request licence.
 *
 * Time is part of the decision on purpose: the parent may be unreachable for days, and a stored
 * 'active' must not outlive its own grace window. "Don't know" is never "unlocked" - a row
 * whose grace_until has passed is EXPIRED even though nobody told us so.
 */
function earliest(...dates: Array<Date | null | undefined>): Date | undefined {
  const real = dates.filter((d): d is Date => d instanceof Date);
  return real.length ? new Date(Math.min(...real.map((d) => d.getTime()))) : undefined;
}

export function resolveLicence(row: LicenceRow | undefined, now: Date): RequestLicence {
  // No row, never checked (status NULL) and the parent's own 'none' all mean "not licensed".
  // A cancelled subscription arrives as 'none'; blockedSince (set when it was first seen after a
  // licence that was valid) lets a bill made before the cancellation still be accepted late.
  if (row?.status === 'none') {
    return { ...EMPTY, parentNone: true, lockedSince: row.blockedSince ?? undefined };
  }
  if (!row || !row.status) return EMPTY;

  // The lapsed states keep their name but carry no modules, so nothing can be entitled by accident.
  const lock = (reason: LicenceReason): RequestLicence => ({
    state: 'EXPIRED',
    modules: new Set(),
    limits: {},
    reason,
    lockedSince: earliest(
      row.blockedSince,
      row.graceUntil && row.graceUntil.getTime() <= now.getTime() ? row.graceUntil : null
    ),
    // Only a genuine expiry may be read after the fact (the owner's rule); a block is locked completely.
    lapsedReadable: reason === 'expired',
  });
  if (row.status === 'expired') return lock(expiredReason(row));
  if (row.status === 'revoked') return lock('revoked');
  if (row.status === 'cancelled') return lock('cancelled');
  if (row.status === 'suspended') return lock('suspended');
  // Any status we do not recognise: locked like a block (fail closed, no read), but honestly named.
  if (row.status !== 'active') return lock('unknown');

  const nowMs = now.getTime();
  // The parent always sends grace_until for an active licence; without it we cannot bound the
  // licence in time, and an unbounded 'active' would never lock. Fail closed.
  if (!row.graceUntil) return lock('unknown');
  if (nowMs > row.graceUntil.getTime()) return lock(expiredReason(row));
  // Still inside the window, but the parent says the subscription itself is blocked.
  // An unrecognised value does not lock a licence that is still in its window.
  const blocked = subscriptionLock(row);
  if (blocked && blocked !== 'unknown') return lock(blocked);

  let state: LicenceStateName = 'VALID';
  if (row.currentPeriodEnd && nowMs > row.currentPeriodEnd.getTime()) {
    // Past the paid period: only the parent's grace window keeps the restaurant running.
    state = 'GRACE';
  }

  const modules = new Set<string>(
    Array.isArray(row.modules) ? row.modules.filter((m): m is string => typeof m === 'string') : []
  );
  const limits: Record<string, number | null> = {};
  if (row.limits && typeof row.limits === 'object') {
    for (const [k, v] of Object.entries(row.limits as Record<string, unknown>)) {
      if (v === null || typeof v === 'number') limits[k] = v;
    }
  }
  return { state, modules, limits };
}

@Injectable()
export class LicenceStateService {
  constructor(@Inject('DRIZZLE_DB') private readonly db: any) {}

  /** One primary-key lookup per request; the row is refreshed out of band by ParentSyncService. */
  async getForTenant(tenantId: string, now: Date = new Date()): Promise<RequestLicence> {
    const [row] = await this.db
      .select()
      .from(schema.tenantLicenceState)
      .where(eq(schema.tenantLicenceState.tenantId, tenantId))
      .limit(1);
    return resolveLicence(row, now);
  }
}
