/**
 * Ends in `.location` on purpose: preferences.ts treats that suffix as
 * session-scoped, so the chosen site is wiped on logout like the per-screen
 * location filters it replaces.
 */
export const GLOBAL_LOCATION_KEY = 'global.location';

/** A stored id the tenant no longer has (deleted site, other tenant) becomes 'all'. */
export function resolveScope(stored: string, locationIds: string[]): 'all' | string {
  return stored !== 'all' && locationIds.includes(stored) ? stored : 'all';
}
