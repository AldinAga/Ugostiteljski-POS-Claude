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

const ATTEMPT_KEY = 'guest-order-attempt';

/** The in-flight order attempt: its idempotency keys and progress (see Attempt in cart.ts). */
export interface StoredAttempt {
  sig: string;
  createKey: string;
  sendKey: string;
  itemIds: string[];
  orderId: string | null;
  added: number;
  lines?: unknown[];
  sendStarted?: boolean;
  unsure?: boolean;
}

// Kept next to the cart so a reload after a lost response retries with the SAME keys; without
// it the next tap opens a second order. Same table/tenant rule as the cart.
export function saveAttempt(source: string | null, attempt: StoredAttempt | null): void {
  try {
    if (!source || !attempt) {
      sessionStorage.removeItem(ATTEMPT_KEY);
      return;
    }
    sessionStorage.setItem(ATTEMPT_KEY, JSON.stringify({ v: VERSION, source, attempt }));
  } catch {
    // Storage unavailable: the attempt just will not survive a reload.
  }
}

export function loadAttempt(source: string | null): StoredAttempt | null {
  if (!source) return null;
  try {
    const raw = sessionStorage.getItem(ATTEMPT_KEY);
    if (!raw) return null;
    const s = JSON.parse(raw) as { v?: number; source?: string; attempt?: StoredAttempt };
    const a = s.attempt;
    if (s.v !== VERSION || s.source !== source || !a) return null;
    if (
      typeof a.sig !== 'string' ||
      typeof a.createKey !== 'string' ||
      typeof a.sendKey !== 'string'
    )
      return null;
    if (!Array.isArray(a.itemIds) || a.itemIds.some((id) => typeof id !== 'string')) return null;
    if (typeof a.added !== 'number' || (a.orderId !== null && typeof a.orderId !== 'string'))
      return null;
    if (a.lines !== undefined && !Array.isArray(a.lines)) return null;
    if (a.sendStarted !== undefined && typeof a.sendStarted !== 'boolean') return null;
    if (a.unsure !== undefined && typeof a.unsure !== 'boolean') return null;
    return a;
  } catch {
    return null;
  }
}
