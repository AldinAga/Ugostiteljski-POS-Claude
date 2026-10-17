import { ALL_MODULES } from '@pos/module-registry';
import * as schema from '../../database/schema';

/**
 * Licence for demo restaurants. Real restaurants get theirs from Centralni admin
 * (ParentSyncService writes tenant_licence_state); a demo has no subscription at the parent,
 * yet LicenceGuard refuses every business route without an active row (402 no_entitlement).
 * So a demo carries a local licence written by the seed: every module, no limits, long
 * enough to outlive any sales demo, renewed on every reset.
 *
 * The hourly parent sweep skips is_demo tenants (ParentSyncService.refreshAllLicences),
 * otherwise the parent -- which has never heard of this tenant -- would lock it.
 */

/**
 * Deterministic and obviously not a parent id (all-zero prefix), shared by every demo:
 * subscription_id only matters to the parent's owner-invite flow, which demos never use.
 */
export const DEMO_SUBSCRIPTION_ID = '00000000-0000-4000-8000-0000000de770';

const DEMO_LICENCE_DAYS = 365;
const DAY_MS = 24 * 60 * 60 * 1000;

export function demoLicenceValues(tenantId: string, now: Date) {
  const periodEnd = new Date(now.getTime() + DEMO_LICENCE_DAYS * DAY_MS);
  return {
    tenantId,
    subscriptionId: DEMO_SUBSCRIPTION_ID,
    status: 'active',
    subscriptionStatus: 'active',
    modules: Object.keys(ALL_MODULES),
    limits: {},
    currentPeriodEnd: periodEnd,
    // resolveLicence treats an active row without grace_until as EXPIRED (fail closed), so
    // the demo sets it explicitly, a week past the period like a real licence.
    graceUntil: new Date(periodEnd.getTime() + 7 * DAY_MS),
    checkedAt: now,
  };
}

/** Insert-or-renew the demo licence. Takes any drizzle executor (db or transaction). */
export async function writeDemoLicence(executor: any, tenantId: string, now: Date): Promise<void> {
  const values = demoLicenceValues(tenantId, now);
  const renewal: Partial<typeof values> = { ...values };
  delete renewal.tenantId;
  await executor
    .insert(schema.tenantLicenceState)
    .values(values)
    .onConflictDoUpdate({ target: schema.tenantLicenceState.tenantId, set: renewal });
}
