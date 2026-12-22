import { create } from 'zustand';

export interface UnfiscalizedSale {
  orderId: string;
  /** What the till knows: the fiscal outcome text shown to the cashier on the payment screen. */
  message: string;
  /** What the cashier needs to recognise the sale. All optional: an old or partial entry still shows. */
  totalMinor?: number;
  currency?: string;
  tableLabel?: string;
  locationId?: string;
  /** Whose sale it is: the warning shows only to the same tenant (a till can be signed in elsewhere). */
  tenantId?: string;
  /** ISO time the problem was recorded. */
  at?: string;
}

interface UnfiscalizedState {
  sales: UnfiscalizedSale[];
  add(sale: UnfiscalizedSale): void;
  dismiss(orderId: string): void;
}

const STORAGE_KEY = 'pos.unfiscalized.sales';

function load(): UnfiscalizedSale[] {
  try {
    const parsed = JSON.parse(localStorage.getItem(STORAGE_KEY) ?? '[]') as unknown;
    if (!Array.isArray(parsed)) return [];
    return parsed.filter(
      (s): s is UnfiscalizedSale =>
        !!s && typeof s.orderId === 'string' && typeof s.message === 'string'
    );
  } catch {
    return [];
  }
}

function save(sales: UnfiscalizedSale[]) {
  try {
    if (sales.length === 0) localStorage.removeItem(STORAGE_KEY);
    else localStorage.setItem(STORAGE_KEY, JSON.stringify(sales));
  } catch {
    // Storage unavailable: the warning still shows for this visit.
  }
}

/**
 * Paid sales whose fiscal receipt failed or is unknown AFTER the cashier had already left the
 * payment screen (browser back, a tab switch). The payment screen would have shown a retry; with
 * it gone, this is the only place the problem is still visible. Kept in localStorage so a reload
 * (F5) does not erase the trace: the sale stays flagged until its receipt is seen or the cashier
 * dismisses it. Cleared per order when a receipt succeeds, or the receipt list shows one.
 */
export const useUnfiscalizedStore = create<UnfiscalizedState>((set) => ({
  sales: load(),
  add: (sale) =>
    set((s) => {
      const sales = [...s.sales.filter((x) => x.orderId !== sale.orderId), sale];
      save(sales);
      return { sales };
    }),
  dismiss: (orderId) =>
    set((s) => {
      const sales = s.sales.filter((x) => x.orderId !== orderId);
      save(sales);
      return { sales };
    }),
}));
