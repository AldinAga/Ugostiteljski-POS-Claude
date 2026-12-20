import type { GuestCartItem } from '@/stores/cart';

const KEY = 'guest-cart';
/** Bump when GuestCartItem changes shape; older payloads are dropped, not migrated. */
const VERSION = 1;

interface Stored {
  v: number;
  /** tenant:table the cart was built for; another table or tenant never inherits it. */
  source: string;
  items: GuestCartItem[];
}

export function cartSource(session: { tenantId: string; tableId: string } | null): string | null {
  return session ? `${session.tenantId}:${session.tableId}` : null;
}

export function saveCart(source: string | null, items: GuestCartItem[]): void {
  try {
    if (!source || items.length === 0) {
      sessionStorage.removeItem(KEY);
      return;
    }
    sessionStorage.setItem(KEY, JSON.stringify({ v: VERSION, source, items } satisfies Stored));
  } catch {
    // Storage unavailable (private mode): the cart just will not survive a reload.
  }
}

export function loadCart(source: string | null): GuestCartItem[] {
  if (!source) return [];
  try {
    const raw = sessionStorage.getItem(KEY);
    if (!raw) return [];
    const s = JSON.parse(raw) as Partial<Stored>;
    if (s.v !== VERSION || s.source !== source || !Array.isArray(s.items)) return [];
    return s.items;
  } catch {
    return [];
  }
}
