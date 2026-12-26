export function getApiUrl(): string {
  return '/api/backend';
}

export function getAppName(): string {
  return process.env.NEXT_PUBLIC_APP_NAME || 'Upravljanje lokalom';
}

export function getCrashReportUrl(): string {
  return process.env.NEXT_PUBLIC_CRASH_REPORT_URL || '';
}

/** Support contact (email, tel:, https: link) shown on /pretplata; empty = no button. */
export function getSupportContact(): string {
  return process.env.NEXT_PUBLIC_SUPPORT_CONTACT || '';
}
