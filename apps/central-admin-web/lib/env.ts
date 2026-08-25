export function getApiUrl(): string {
  return process.env.NEXT_PUBLIC_API_URL || 'http://localhost:3000/api/v1/central';
}

export function getAppName(): string {
  return process.env.NEXT_PUBLIC_APP_NAME || 'Ugostiteljski POS - Central Admin';
}

/**
 * Use in-memory fixtures instead of the real cloud-api.
 *
 * OPT-IN, and deliberately so. This used to default to ON, which meant a production
 * build that simply forgot to set `NEXT_PUBLIC_USE_MOCK_API` served fabricated tenant
 * counts and device statuses to a central operator with nothing on screen to say so.
 * Invented data presented as real is worse than an error page, because the operator
 * makes decisions on it. Only the explicit strings `true`/`1` turn mocks on; anything
 * else (including the variable being absent) means "talk to the real API".
 *
 * When this IS on, `MockModeBanner` renders the app-wide "DEMO PODACI" alert so the
 * mode is never invisible.
 */
export function useMockApi(): boolean {
  const flag = process.env.NEXT_PUBLIC_USE_MOCK_API;
  return flag === 'true' || flag === '1';
}
