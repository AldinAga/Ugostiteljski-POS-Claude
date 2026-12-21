import { useAuthStore } from '@/stores/authStore';
import { readDeviceCredential } from '@/utils/deviceCredential';

/**
 * The last board a screen loaded live, kept across a restart. Orders otherwise live only in
 * memory, so a wall screen restarted while the cloud refuses reads (licence lock, outage) would
 * come back empty. Shown only as a labelled snapshot, never as live data.
 */

/** Older than this the snapshot says nothing useful about the kitchen any more. */
export const BOARD_CACHE_MAX_AGE_MS = 12 * 60 * 60_000;

/**
 * `kds_`-prefixed: the till shares this origin behind the gateway. Scoped to the restaurant
 * (the staff session's tenant, or behind the gateway the paired device, which belongs to exactly
 * one) and to location and screen, so one station never restores another's tickets.
 */
export function boardCacheKey(locationId: string | null, screen: string | null): string | null {
  if (!locationId || !screen) return null;
  const device = readDeviceCredential();
  const owner = useAuthStore.getState().user?.tenantId ?? device?.tenantId ?? device?.deviceId;
  return owner ? `kds_board_cache:${owner}:${locationId}:${screen}` : null;
}

/** Sign-out: drop every saved board (only our prefix; the till shares this origin). */
export function clearBoardCaches(): void {
  try {
    for (const k of Object.keys(localStorage)) {
      if (k.startsWith('kds_board_cache:')) localStorage.removeItem(k);
    }
  } catch {
    // No storage: nothing was saved.
  }
}

export function saveBoardCache(key: string | null, data: unknown): void {
  if (!key) return;
  try {
    localStorage.setItem(key, JSON.stringify({ savedAt: Date.now(), data }));
  } catch {
    // No storage or full: the screen just has no snapshot after a restart.
  }
}

export function loadBoardCache<T>(key: string | null): { savedAt: number; data: T } | null {
  if (!key) return null;
  try {
    const raw = JSON.parse(localStorage.getItem(key) ?? 'null') as {
      savedAt?: unknown;
      data?: T;
    } | null;
    const age = typeof raw?.savedAt === 'number' ? Date.now() - raw.savedAt : NaN;
    if (!(age >= 0 && age <= BOARD_CACHE_MAX_AGE_MS) || raw?.data == null) return null;
    return { savedAt: raw.savedAt as number, data: raw.data };
  } catch {
    return null;
  }
}

/** "HH:MM" of a snapshot, for the label that marks it as one. */
export function cacheTimeLabel(savedAt: number): string {
  const at = new Date(savedAt).toLocaleTimeString('hr-HR', { hour: '2-digit', minute: '2-digit' });
  return `Poslednje stanje ${at}, sačuvano na ovom ekranu. Nije uživo.`;
}
