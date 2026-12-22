// Leaf module (no imports): sign-out, unpair and rejection paths import it without an import cycle.
export const BOARD_CACHE_PREFIX = 'kds_board_cache:';

/** Drop every saved board (only our prefix; the till shares this origin). */
export function clearBoardCaches(): void {
  try {
    for (const k of Object.keys(localStorage)) {
      if (k.startsWith(BOARD_CACHE_PREFIX)) localStorage.removeItem(k);
    }
  } catch {
    // No storage: nothing was saved.
  }
}
