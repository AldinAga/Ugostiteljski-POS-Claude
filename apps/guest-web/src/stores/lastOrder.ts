const KEY = 'guest-last-order';
/** A finished order stops being interesting; after this the tracker is not restored on reload. */
export const LAST_ORDER_TTL_MS = 2 * 60 * 60 * 1000;

interface Stored {
  orderId: string;
  /** Ties the id to one guest session: a new session (other table, re-scan) never inherits it. */
  accessToken: string;
  at: number;
}

export function saveLastOrder(orderId: string, accessToken: string): void {
  try {
    sessionStorage.setItem(
      KEY,
      JSON.stringify({ orderId, accessToken, at: Date.now() } satisfies Stored)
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

export function loadLastOrder(accessToken: string | undefined): string | null {
  if (!accessToken) return null;
  try {
    const raw = sessionStorage.getItem(KEY);
    if (!raw) return null;
    const s = JSON.parse(raw) as Partial<Stored>;
    if (
      s.accessToken !== accessToken ||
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
