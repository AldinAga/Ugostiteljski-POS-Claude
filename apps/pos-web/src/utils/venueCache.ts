import { getActiveTenantId } from '@/utils/tenant';

/**
 * The floor plan and the location id, kept per restaurant, for a till whose cloud refuses it.
 *
 * A locked licence makes cloud-api answer 402 to GET /locations, /areas and /tables, which would
 * leave the table screen empty and a cashier with an open bill unable to reach it. These values
 * are read only after such a refusal (stores/tables.ts, stores/cart.ts), never in place of a
 * successful answer. Layout and an id, nothing a guest or a bill depends on; the table STATUS in
 * it is as old as the last good load, and the screens treat it that way.
 */
const KEY_PREFIX = 'pos.venueCache.v1.';

interface VenueCache {
  locationId?: string;
  plans?: Record<string, { areas?: unknown[]; tables?: unknown[] } | undefined>;
}

function keyFor(): string | null {
  const tenantId = getActiveTenantId();
  return tenantId ? `${KEY_PREFIX}${tenantId}` : null;
}

function read(): VenueCache {
  const key = keyFor();
  if (!key) return {};
  try {
    const parsed: unknown = JSON.parse(window.localStorage.getItem(key) ?? '{}');
    return parsed && typeof parsed === 'object' ? (parsed as VenueCache) : {};
  } catch {
    return {};
  }
}

function write(patch: VenueCache): void {
  const key = keyFor();
  if (!key) return;
  try {
    window.localStorage.setItem(key, JSON.stringify({ ...read(), ...patch }));
  } catch {
    // A full or blocked storage only loses the fallback.
  }
}

export function cacheLocationId(locationId: string): void {
  write({ locationId });
}

export function cachedLocationId(): string | null {
  const { locationId } = read();
  return typeof locationId === 'string' && locationId ? locationId : null;
}

/** One plan per location: a restaurant with several locations must not see another's tables. */
export function cacheFloorPlan<A, T>(locationId: string, areas: A[], tables: T[]): void {
  write({ plans: { ...read().plans, [locationId]: { areas, tables } } });
}

export function cachedFloorPlan<A, T>(locationId: string): { areas: A[]; tables: T[] } | null {
  const plan = read().plans?.[locationId];
  return plan && Array.isArray(plan.areas) && Array.isArray(plan.tables)
    ? { areas: plan.areas as A[], tables: plan.tables as T[] }
    : null;
}
