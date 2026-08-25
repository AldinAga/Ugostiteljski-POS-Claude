export function getApiUrl(): string {
  // cloud-api listens on port 3000 with a global "/api/v1" prefix (see
  // apps/cloud-api/src/main.ts) — not a separate "/api" root.
  return process.env.NEXT_PUBLIC_API_URL || 'http://localhost:3000/api/v1';
}

export function getAppName(): string {
  return process.env.NEXT_PUBLIC_APP_NAME || 'Ugostiteljski POS - Admin';
}

/**
 * Where client crash reports are POSTed. Empty string (the default) disables
 * crash reporting entirely.
 *
 * Deliberately NOT defaulted to `${getApiUrl()}/telemetry/crash`: cloud-api
 * does not implement that route yet, and a default pointing at a non-existent
 * endpoint would make every deployment quietly 404 on every crash while
 * looking, in code review, like reporting was switched on. Opt in explicitly
 * once the route exists — see docs/crash-reporting.md.
 */
export function getCrashReportUrl(): string {
  return process.env.NEXT_PUBLIC_CRASH_REPORT_URL || '';
}

export function getDefaultTenantId(): string {
  // cloud-api's LoginDto requires tenantId as a mandatory UUID (see
  // apps/cloud-api/src/modules/auth/auth.dto.ts) — there is no tenant
  // selection UI yet, so this mirrors pos-web's VITE_DEFAULT_TENANT_ID
  // convention (apps/pos-web/src/utils/config.ts) for a single hardcoded
  // tenant per deployment. Empty string means "not configured".
  return process.env.NEXT_PUBLIC_DEFAULT_TENANT_ID || '';
}
