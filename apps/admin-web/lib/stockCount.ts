/** Parses a typed quantity ("2,5", "2.5", " 3 ") to a number; null when empty or invalid/negative. */
export function parseCountInput(text: string): number | null {
  const t = text.trim().replace(',', '.');
  if (t === '' || !/^\d+(\.\d{1,6})?$/.test(t)) return null;
  return Number(t);
}

/** Counted minus system quantity, rounded to 6 decimals (server numeric scale). */
export function countVariance(counted: number, system: string | number | null | undefined): number {
  return Math.round((counted - Number(system ?? 0)) * 1e6) / 1e6;
}

/**
 * Posting books `counted - line.systemQuantity` as returned by the server. If that stored
 * system quantity differs from the current on-hand, the booked correction would be wrong.
 */
export function systemQuantityMismatch(
  serverSystem: string | number | null | undefined,
  onHand: string | number | null | undefined
): boolean {
  return Math.abs(Number(serverSystem ?? 0) - Number(onHand ?? 0)) > 1e-6;
}

export type StockCountAction = 'start' | 'line' | 'complete' | 'post';

/**
 * Serbian copy for the stock-count API errors. The server answers 404 (not 409) when start,
 * complete or post find the count in the wrong state, and 409 only for set-line on a count that
 * is not in progress. A missing product is told apart from a missing count by the English
 * message the server sends (`Inventory product not found`); there is no error code to key on.
 */
export function stockCountErrorMessage(err: unknown, action: StockCountAction = 'line'): string {
  const status = (err as { status?: number } | null)?.status;
  const message = err instanceof Error ? err.message : '';
  if (status === 400) return 'Količina nije ispravna. Unesite broj od 0 naviše.';
  if (status === 404) {
    if (action === 'line') {
      return /product/i.test(message)
        ? 'Artikal nije pronađen.'
        : 'Popis nije pronađen. Osvežite stranicu.';
    }
    return 'Popis nije pronađen ili više nije u stanju za ovu radnju. Osvežite stranicu.';
  }
  if (status === 409) return 'Popis nije u toku. Osvežite stranicu.';
  return message || 'Radnja nije uspela. Pokušajte ponovo.';
}
