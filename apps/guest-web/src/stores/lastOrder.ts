const KEY = 'guest-last-order';
/** A finished order stops being interesting; after this the tracker is not restored on reload. */
export const LAST_ORDER_TTL_MS = 2 * 60 * 60 * 1000;

interface Stored {
  orderId: string;
  /**
   * tenantId:tableId (cartSource). Tied to the TABLE, not the access token: every scan of a QR issues
   * a new token, so a token key lost the guest's own order on a re-scan. The server also decides
   * ownership by table, and sessionStorage is per tab, so this is still one guest's tab. Another
   * table or tenant never inherits it.
   */
  source: string;
  at: number;
}

export function saveLastOrder(orderId: string, source: string): void {
  try {
    sessionStorage.setItem(
      KEY,
      JSON.stringify({ orderId, source, at: Date.now() } satisfies Stored)
    );
  } catch {
    // Storage unavailable (private mode): the tracker just will not survive a reload.
  }
}

export function clearLastOrder(): void {
  try {
    sessionStorage.removeItem(KEY);
  } catch {
    // see saveLastOrder
  }
}

export function loadLastOrder(source: string | null | undefined): string | null {
  if (!source) return null;
  try {
    const raw = sessionStorage.getItem(KEY);
    if (!raw) return null;
    const s = JSON.parse(raw) as Partial<Stored>;
    if (
      s.source !== source ||
      typeof s.orderId !== 'string' ||
      typeof s.at !== 'number' ||
      Date.now() - s.at > LAST_ORDER_TTL_MS
    ) {
      clearLastOrder();
      return null;
    }
    return s.orderId;
  } catch {
    return null;
  }
}
