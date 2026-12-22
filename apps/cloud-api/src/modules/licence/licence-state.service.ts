import { Inject, Injectable } from '@nestjs/common';
import { eq } from 'drizzle-orm';
import * as schema from '../../database/schema';

export type LicenceStateName = 'VALID' | 'GRACE' | 'EXPIRED' | 'NONE';

/**
 * Why a licence is EXPIRED. Only 'expired' is a genuine end of the paid period; the other three
 * are the parent's decision to block the restaurant. Clients and later read-after-expiry rules key
 * on this, never on the state name alone (suspended is also "EXPIRED" to the UIs).
 */
export type LicenceReason = 'expired' | 'suspended' | 'revoked' | 'cancelled';

/** What guards downstream of LicenceGuard read from `request.licence`. */
export interface RequestLicence {
  state: LicenceStateName;
  modules: ReadonlySet<string>;
  limits: Record<string, number | null>;
  /** Set exactly when state is EXPIRED. */
  reason?: LicenceReason;
  /** true only for a genuine expiry (reason 'expired'); see resolveLicence. */
  lapsedReadable?: boolean;
}

const EMPTY: RequestLicence = { state: 'NONE', modules: new Set(), limits: {} };

interface LicenceRow {
  status: string | null;
  modules: unknown;
  limits: unknown;
  currentPeriodEnd: Date | null;
  graceUntil: Date | null;
}

/**
 * Turns the stored copy of the parent's verdict into a request licence.
 *
 * Time is part of the decision on purpose: the parent may be unreachable for days, and a stored
 * 'active' must not outlive its own grace window. "Don't know" is never "unlocked" - a row
 * whose grace_until has passed is EXPIRED even though nobody told us so.
 */
export function resolveLicence(row: LicenceRow | undefined, now: Date): RequestLicence {
  // No row, never checked (status NULL) and the parent's own 'none' all mean "not licensed".
  if (!row || !row.status || row.status === 'none') return EMPTY;

  // The lapsed states keep their name but carry no modules, so nothing can be entitled by accident.
  const lock = (reason: LicenceReason): RequestLicence => ({
    state: 'EXPIRED',
    modules: new Set(),
    limits: {},
    reason,
    // Only a genuine expiry may be read after the fact (the owner's rule); a block is locked completely.
    lapsedReadable: reason === 'expired',
  });
  if (row.status === 'expired') return lock('expired');
  if (row.status === 'revoked') return lock('revoked');
  if (row.status === 'cancelled') return lock('cancelled');
  // 'suspended' and any status we do not know: a block, never an expiry (fail closed, no read).
  if (row.status !== 'active') return lock('suspended');

  const nowMs = now.getTime();
  // The parent always sends grace_until for an active licence; without it we cannot bound the
  // licence in time, and an unbounded 'active' would never lock. Fail closed.
  if (!row.graceUntil) return lock('suspended');
  if (nowMs > row.graceUntil.getTime()) return lock('expired');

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
