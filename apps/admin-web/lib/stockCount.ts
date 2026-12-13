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
