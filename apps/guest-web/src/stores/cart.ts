import { create } from 'zustand';
import { apiClient } from '@/api/client';
import { useSessionStore } from '@/stores/session';
import type { Product } from '@/stores/catalog';

export interface GuestCartItem {
  id: string;
  productId: string;
  productName: string;
  quantity: number;
  unitPriceMinor: number;
}

interface OrderCreateResponse {
  id: string;
}

interface CartState {
  items: GuestCartItem[];
  isSubmitting: boolean;
  error: string | null;
  lastOrderId: string | null;

  addProduct: (product: Product) => void;
  changeQuantity: (itemId: string, delta: number) => void;
  clearError: () => void;
  submitOrder: () => Promise<void>;
  reset: () => void;
}

function localId(): string {
  return crypto.randomUUID();
}

export const useCartStore = create<CartState>((set, get) => ({
  items: [],
  isSubmitting: false,
  error: null,
  lastOrderId: null,

  // Tapping a product tile adds one, or increments the existing line for that product --
  // merged by productId so the cart reads as "2x Espresso," not two separate 1x lines, the
  // way a guest ordering on their own phone expects (unlike the staff POS, which asks for an
  // exact quantity up front via QuantityModal).
  addProduct: (product) => {
    set((state) => {
      const existing = state.items.find((item) => item.productId === product.id);
      if (existing) {
        return {
          items: state.items.map((item) =>
            item.id === existing.id ? { ...item, quantity: item.quantity + 1 } : item
          ),
        };
      }
      return {
        items: [
          ...state.items,
          {
            id: localId(),
            productId: product.id,
            productName: product.name,
            quantity: 1,
            unitPriceMinor: product.basePriceMinor,
          },
        ],
      };
    });
  },

  changeQuantity: (itemId, delta) => {
    set((state) => ({
      items: state.items
        .map((item) => (item.id === itemId ? { ...item, quantity: item.quantity + delta } : item))
        .filter((item) => item.quantity > 0),
    }));
  },

  clearError: () => set({ error: null }),

  // Three calls in sequence (create -> add each item -> send to kitchen), same shape as
  // pos-web's own order flow -- the difference is this hits cloud-api directly rather than
  // going through site-gateway's local-first outbox, since a guest's own phone has no local
  // device to write to and no offline case to cover (see api/client.ts). A failure partway
  // through (e.g. the order was created but one item failed to add) is surfaced as an error
  // with the cart left intact, not silently retried or dropped -- the guest can just tap
  // "Pošalji" again, and a fresh order is created rather than resuming a half-built one, which
  // is the honest behaviour here: there is no idempotency key threading the three calls
  // together the way a single local transaction would.
  submitOrder: async () => {
    const { items } = get();
    const session = useSessionStore.getState().session;
    if (!session || items.length === 0) return;

    set({ isSubmitting: true, error: null });
    try {
      const order = await apiClient.post<OrderCreateResponse>('/orders', {
        locationId: session.locationId,
        tableId: session.tableId,
        type: 'dine_in',
      });

      for (const item of items) {
        await apiClient.post(`/orders/${order.id}/items`, {
          productId: item.productId,
          productName: item.productName,
          quantity: item.quantity,
          unitPriceMinor: item.unitPriceMinor,
        });
      }

      await apiClient.post(`/orders/${order.id}/send-to-kitchen`, {});

      set({ items: [], isSubmitting: false, lastOrderId: order.id });
    } catch (err) {
      set({
        isSubmitting: false,
        error: err instanceof Error ? err.message : 'Slanje narudžbine nije uspelo.',
      });
    }
  },

  reset: () => set({ items: [], error: null, lastOrderId: null }),
}));
