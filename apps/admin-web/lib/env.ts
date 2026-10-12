export function getApiUrl(): string {
  return '/api/backend';
}

export function getAppName(): string {
  return process.env.NEXT_PUBLIC_APP_NAME || 'Upravljanje lokalom';
}

export function getCrashReportUrl(): string {
  return process.env.NEXT_PUBLIC_CRASH_REPORT_URL || '';
}

export function getDefaultTenantId(): string {
  return process.env.NEXT_PUBLIC_DEFAULT_TENANT_ID || '';
}
