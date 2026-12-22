// Leaf module (no imports): sign-out, unpair and rejection paths import it without an import cycle.
export const BOARD_CACHE_PREFIX = 'kds_board_cache:';

/**
 * The service worker's Cache Storage for /api/ answers (vite.config.ts imports this name). Board and
 * expo reads are NetworkOnly now, but a cache an older SW filled may still hold one, so it goes too.
 */
export const KDS_API_CACHE_NAME = 'kds-session-api-v2';

let dropInMemory: (() => void) | null = null;

/**
 * What lives only in memory and goes with the saved boards (kdsStore's gateway queue). Registered
 * by the store, because this leaf module must not import it.
 */
export function onBoardCachesCleared(fn: () => void): void {
  dropInMemory = fn;
}

/** Drop every saved board (only our prefix and our SW cache; the till shares this origin). */
export function clearBoardCaches(): void {
  dropInMemory?.();
  try {
    for (const k of Object.keys(localStorage)) {
      if (k.startsWith(BOARD_CACHE_PREFIX)) localStorage.removeItem(k);
    }
  } catch {
    // No storage: nothing was saved.
  }
  // No Cache Storage (jsdom, an older browser, a plain-http gateway origin): no SW cache either.
  if (!('caches' in globalThis)) return;
  try {
    void caches.delete(KDS_API_CACHE_NAME).catch(() => {});
  } catch {
    // A browser that refuses Cache Storage here has nothing saved in it.
  }
}
