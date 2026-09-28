export function getApiUrl(): string {
  return '/api/backend';
}

export function getAppName(): string {
  return process.env.NEXT_PUBLIC_APP_NAME || 'Ugostiteljski POS - Central Admin';
}

export function getCrashReportUrl(): string {
  return process.env.NEXT_PUBLIC_CRASH_REPORT_URL || '';
}

/** Where the demo's POS and admin logins live; overridable per deployment. */
export function posWebUrl(): string {
  return process.env.NEXT_PUBLIC_POS_WEB_URL || 'http://localhost:18081';
}
export function adminWebUrl(): string {
  return process.env.NEXT_PUBLIC_ADMIN_WEB_URL || 'http://localhost:13001';
}

/** Domain fixtures are an explicit UI-development mode; authentication stays real. */
export function useMockApi(): boolean {
  const flag = process.env.NEXT_PUBLIC_USE_MOCK_API;
  return flag === 'true' || flag === '1';
}
