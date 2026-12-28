import { Inject, Injectable } from '@nestjs/common';
import { and, count, eq } from 'drizzle-orm';
import * as schema from '../../database/schema';
import { LicenceReason, LicenceStateName, resolveLicence } from './licence-state.service';

export interface LicenceStatus {
  state: LicenceStateName;
  /** Why the state is EXPIRED; null otherwise. Dates below are only meaningful for 'expired'. */
  reason: LicenceReason | null;
  currentPeriodEnd: string | null;
  graceUntil: string | null;
  /**
   * The licence runs on a trial subscription and is not locked. The till shows "Probna verzija"
   * from it; `currentPeriodEnd` is the day the trial ends.
   */
  trial: boolean;
  modules: string[];
  limits: Record<string, number | null>;
  usage: { locations: number; devices: number; users: number };
}

const TRIAL_SUBSCRIPTION = new Set(['trial', 'trialing']);

/** Read-only view of a restaurant's licence and how much of it is in use. */
@Injectable()
export class LicenceStatusService {
  constructor(@Inject('DRIZZLE_DB') private readonly db: any) {}

  async getStatus(tenantId: string, now: Date = new Date()): Promise<LicenceStatus> {
    const [row] = await this.db
      .select()
      .from(schema.tenantLicenceState)
      .where(eq(schema.tenantLicenceState.tenantId, tenantId))
      .limit(1);
    // The same resolver LicenceGuard uses, so this page can never disagree with the lock.
    const licence = resolveLicence(row, now);

    const [locations, devices, users] = await Promise.all([
      this.count(
        schema.locations,
        and(eq(schema.locations.tenantId, tenantId), eq(schema.locations.isActive, true))
      ),
      this.count(
        schema.devices,
        and(eq(schema.devices.tenantId, tenantId), eq(schema.devices.status, 'active'))
      ),
      this.count(
        schema.employees,
        and(eq(schema.employees.tenantId, tenantId), eq(schema.employees.isActive, true))
      ),
    ]);

    return {
      state: licence.state,
      reason: licence.reason ?? null,
      currentPeriodEnd:
        licence.reason !== 'expired' && licence.state === 'EXPIRED'
          ? null
          : row?.currentPeriodEnd
            ? row.currentPeriodEnd.toISOString()
            : null,
      graceUntil:
        licence.reason !== 'expired' && licence.state === 'EXPIRED'
          ? null
          : row?.graceUntil
            ? row.graceUntil.toISOString()
            : null,
      trial:
        licence.state !== 'EXPIRED' &&
        licence.state !== 'NONE' &&
        TRIAL_SUBSCRIPTION.has((row?.subscriptionStatus ?? '').trim().toLowerCase()),
      modules: [...licence.modules],
      limits: licence.limits,
      usage: { locations, devices, users },
    };
  }

  private async count(table: any, where: any): Promise<number> {
    const [r] = await this.db.select({ n: count() }).from(table).where(where);
    return Number(r?.n ?? 0);
  }
}
