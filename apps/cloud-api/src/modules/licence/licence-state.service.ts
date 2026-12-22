import { Inject, Injectable } from '@nestjs/common';
import { eq } from 'drizzle-orm';
import * as schema from '../../database/schema';

export type LicenceStateName = 'VALID' | 'GRACE' | 'EXPIRED' | 'NONE';

/** What guards downstream of LicenceGuard read from `request.licence`. */
export interface RequestLicence {
  state: LicenceStateName;
  modules: ReadonlySet<string>;
  limits: Record<string, number | null>;
  /** true only for a genuine expiry; see resolveLicence. Never true for NONE/VALID/GRACE. */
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
  // lapsedReadable is true ONLY for a genuine expiry (the owner's rule: after expiry the kitchen
  // and till keep seeing what is open). A suspension, revocation, cancellation, an unknown status
  // or an active row we cannot bound in time are locked completely: not their expiry to read.
  const lock: RequestLicence = {
    state: 'EXPIRED',
    modules: new Set(),
    limits: {},
    lapsedReadable: false,
  };
  if (row.status === 'expired') return { ...lock, lapsedReadable: true };
  if (row.status !== 'active') return lock;

  const nowMs = now.getTime();
  // The parent always sends grace_until for an active licence; without it we cannot bound the
  // licence in time, and an unbounded 'active' would never lock. Fail closed, and not readable
  // either: we do not know that it expired.
  if (!row.graceUntil) return lock;
  if (nowMs > row.graceUntil.getTime()) return { ...lock, lapsedReadable: true };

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
