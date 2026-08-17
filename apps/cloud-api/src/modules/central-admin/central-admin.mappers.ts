/**
 * Field mappings between the real DB schema (tenants.status, subscriptions.status)
 * and the richer two-axis status model apps/central-admin-web's `Tenant`/`Subscription`
 * types expect (`technicalStatus` + `subscriptionStatus`, and a 6-value
 * SubscriptionStatus union). The DB enums are narrower than the frontend's, so these
 * mappings are lossy in both directions — documented per-value below and in the task
 * report, not silently invented.
 */

/** `tenants.status` (`active` | `suspended` | `deleted`) -> frontend `TechnicalStatus`. */
export const DB_TENANT_STATUS_TO_TECHNICAL: Record<string, string> = {
  active: 'ACTIVE',
  // The DB has no separate "under maintenance" state; MAINTENANCE reads back as LOCKED,
  // the more conservative (access-denying) interpretation of "suspended".
  suspended: 'LOCKED',
  deleted: 'DECOMMISSIONED',
};

/** frontend `TechnicalStatus` -> `tenants.status`. MAINTENANCE and LOCKED both collapse to `suspended` — the schema has no third state. */
export const TECHNICAL_TO_DB_TENANT_STATUS: Record<string, string> = {
  ACTIVE: 'active',
  MAINTENANCE: 'suspended',
  LOCKED: 'suspended',
  DECOMMISSIONED: 'deleted',
};

/** `subscriptions.status` -> frontend `SubscriptionStatus`. */
export const DB_SUBSCRIPTION_STATUS_TO_FRONTEND: Record<string, string> = {
  active: 'ACTIVE',
  past_due: 'PAST_DUE',
  canceled: 'CANCELLED',
  suspended: 'SUSPENDED',
  trialing: 'TRIAL',
};

/**
 * frontend `SubscriptionStatus` -> `subscriptions.status`. The DB enum has no distinct
 * "expired" state (expiry is modelled as `suspended` via SubscriptionService.checkExpiry),
 * so EXPIRED maps to `canceled` here as the closest "no longer billable" semantic match.
 */
export const FRONTEND_SUBSCRIPTION_STATUS_TO_DB: Record<string, string> = {
  TRIAL: 'trialing',
  ACTIVE: 'active',
  PAST_DUE: 'past_due',
  SUSPENDED: 'suspended',
  EXPIRED: 'canceled',
  CANCELLED: 'canceled',
};

export function dbTenantStatusToTechnical(status: string | undefined | null): string {
  return (status && DB_TENANT_STATUS_TO_TECHNICAL[status]) || 'ACTIVE';
}

export function dbSubscriptionStatusToFrontend(status: string | undefined | null): string {
  return (status && DB_SUBSCRIPTION_STATUS_TO_FRONTEND[status]) || 'EXPIRED';
}
