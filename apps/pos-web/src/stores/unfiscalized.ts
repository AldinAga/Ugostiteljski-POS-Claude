import { create } from 'zustand';

export interface UnfiscalizedSale {
  orderId: string;
  /** What the till knows: the fiscal outcome text shown to the cashier on the payment screen. */
  message: string;
}

interface UnfiscalizedState {
  sales: UnfiscalizedSale[];
  add(sale: UnfiscalizedSale): void;
  dismiss(orderId: string): void;
}

/**
 * Paid sales whose fiscal receipt failed or is unknown AFTER the cashier had already left the
 * payment screen (browser back, a tab switch). The payment screen would have shown a retry; with
 * it gone, this is the only place the problem is still visible. In memory on purpose: it is a
 * prompt to look at the receipt list ("Nedavni računi"), which is the durable record.
 */
export const useUnfiscalizedStore = create<UnfiscalizedState>((set) => ({
  sales: [],
  add: (sale) =>
    set((s) => ({ sales: [...s.sales.filter((x) => x.orderId !== sale.orderId), sale] })),
  dismiss: (orderId) => set((s) => ({ sales: s.sales.filter((x) => x.orderId !== orderId) })),
}));
