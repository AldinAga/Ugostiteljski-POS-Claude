export function getApiUrl(): string {
  return process.env.NEXT_PUBLIC_API_URL || 'http://localhost:3000/api/v1/central';
}

export function getAppName(): string {
  return process.env.NEXT_PUBLIC_APP_NAME || 'Ugostiteljski POS - Central Admin';
}

/** Use in-memory fixtures when central-api is not available (default true for local shell). */
export function useMockApi(): boolean {
  const flag = process.env.NEXT_PUBLIC_USE_MOCK_API;
  if (flag === 'false' || flag === '0') return false;
  return true;
}
