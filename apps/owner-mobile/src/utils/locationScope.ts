/**
 * Ends in `.location` on purpose: preferences.ts treats that suffix as
 * session-scoped, so the chosen site is wiped on logout like the per-screen
 * location filters it replaces.
 */
export const GLOBAL_LOCATION_KEY = 'global.location';

type ReportLocation = { id: string; name: string };

/** Analytics requires one location, so the request and switcher share the same fallback. */
export function resolveReportLocation(
  scope: string,
  locations: readonly ReportLocation[],
): ReportLocation | undefined {
  return (scope === 'all' ? undefined : locations.find((loc) => loc.id === scope)) ?? locations[0];
}

/** A stored id the tenant no longer has (deleted site, other tenant) becomes 'all'. */
export function resolveScope(stored: string, locationIds: string[]): 'all' | string {
  return stored !== 'all' && locationIds.includes(stored) ? stored : 'all';
}
