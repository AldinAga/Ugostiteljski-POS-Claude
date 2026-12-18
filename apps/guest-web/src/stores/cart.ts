import { create } from 'zustand';
import { apiClient } from '@/api/client';
import { useSessionStore } from '@/stores/session';
import { t, useLangStore } from '@/i18n';
import { clearLastOrder, loadLastOrder, saveLastOrder } from '@/stores/lastOrder';
import { newIdempotencyKey } from '@/utils/idempotency';
import type { Product } from '@/stores/catalog';
import { modifierDeltaMinor, type CartModifier } from '@/utils/modifierSelection';

export interface GuestCartItem {
  id: string;
  productId: string;
  productName: string;
  quantity: number;
  /** Base price plus modifier deltas; display only, cloud-api reprices from the catalog. */
  unitPriceMinor: number;
  modifiers: CartModifier[];
  note: string;
}

interface OrderCreateResponse {
  id: string;
}

interface CartState {
  items: GuestCartItem[];
  isSubmitting: boolean;
  error: string | null;
  lastOrderId: string | null;

  addProduct: (product: Product, options?: { modifiers?: CartModifier[]; note?: string }) => void;
  setNote: (itemId: string, note: string) => void;
  changeQuantity: (itemId: string, delta: number) => void;
  clearError: () => void;
  submitOrder: () => Promise<void>;
  reset: () => void;
}

function localId(): string {
  // crypto.randomUUID exists only in secure contexts; over plain http (staging) it is undefined.
  return newIdempotencyKey();
}

/** cloud-api error body: Nest's `{ message }` (a string, or a list from validation). */
function serverMessage(err: unknown): string | undefined {
  const message = (err as { response?: { data?: { message?: unknown } } } | null)?.response?.data
    ?.message;
  return typeof message === 'string' && message.trim() ? message : undefined;
}

export const useCartStore = create<CartState>((set, get) => ({
  items: [],
  isSubmitting: false,
  error: null,
  // Restored after a reload so /poslato keeps tracking the order; null for another session.
  lastOrderId: loadLastOrder(useSessionStore.getState().session?.accessToken),

  // Tapping a product tile adds one, or increments the existing line for that product --
  // merged by productId so the cart reads as "2x Espresso," not two separate 1x lines, the
  // way a guest ordering on their own phone expects (unlike the staff POS, which asks for an
  // exact quantity up front via QuantityModal).
  addProduct: (product, options) => {
    const modifiers = options?.modifiers ?? [];
    const note = (options?.note ?? '').trim();
    const keyOf = (mods: CartModifier[]) =>
      mods
        .map((m) => m.modifierId)
        .sort()
        .join(',');
    set((state) => {
      // Same product with the same choices and note merges; anything else is its own line.
      const existing = state.items.find(
        (item) =>
          item.productId === product.id &&
          item.note === note &&
          keyOf(item.modifiers) === keyOf(modifiers)
      );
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
            unitPriceMinor: product.basePriceMinor + modifierDeltaMinor(modifiers),
            modifiers,
            note,
          },
        ],
      };
    });
  },

  setNote: (itemId, note) => {
    set((state) => ({
      items: state.items.map((item) =>
        item.id === itemId ? { ...item, note: note.slice(0, 200) } : item
      ),
    }));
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
  // "Pošalji" again, and a fresh order is created rather than resuming a half-built one.
  //
  // create and send-to-kitchen are both @Idempotent() on cloud-api (order.controller.ts) and
  // 400 without an Idempotency-Key header -- confirmed live against the real endpoint, not
  // assumed. add-item carries no such decorator, so it gets none; sending one on a route that
  // doesn't expect it would be harmless, but matching the server's actual contract exactly
  // (not "every write gets a key, just in case") is the point.
  submitOrder: async () => {
    const { items } = get();
    const session = useSessionStore.getState().session;
    if (!session || items.length === 0) return;

    set({ isSubmitting: true, error: null });
    try {
      const order = await apiClient.post<OrderCreateResponse>(
        '/orders',
        {
          locationId: session.locationId,
          tableId: session.tableId,
          type: 'dine_in',
          employeeId: session.employeeId,
        },
        { headers: { 'Idempotency-Key': newIdempotencyKey() } }
      );

      for (const item of items) {
        await apiClient.post(`/orders/${order.id}/items`, {
          productId: item.productId,
          productName: item.productName,
          quantity: item.quantity,
          unitPriceMinor: item.unitPriceMinor,
          modifiers: item.modifiers.map((m) => ({ ...m, quantity: 1 })),
          ...(item.note.trim() ? { note: item.note.trim() } : {}),
          employeeId: session.employeeId,
        });
      }

      await apiClient.post(
        `/orders/${order.id}/send-to-kitchen`,
        { employeeId: session.employeeId },
        { headers: { 'Idempotency-Key': newIdempotencyKey() } }
      );

      saveLastOrder(order.id, session.accessToken);
      set({ items: [], isSubmitting: false, lastOrderId: order.id });
    } catch (err) {
      // The server's own (Serbian) sentence when it gave one -- e.g. „Porudžbinu sada vodi
      // konobar — pozovite konobara“ once a till has taken the table over; the "Pozovi
      // konobara" button keeps working. Axios's own English text is never shown to a guest.
      // The server's sentences are Serbian only and carry no code to map, so other languages get
      // the generic text rather than a Serbian sentence in the middle of an English page.
      const fromServer = useLangStore.getState().lang === 'sr' ? serverMessage(err) : undefined;
      set({ isSubmitting: false, error: fromServer ?? t('cart.submitFailed') });
    }
  },

  reset: () => {
    clearLastOrder();
    set({ items: [], error: null, lastOrderId: null });
  },
}));

// The session ended (401, re-scan, other table): the remembered order is not this guest's any more.
useSessionStore.subscribe((state) => {
  if (!state.session) {
    clearLastOrder();
    useCartStore.setState({ lastOrderId: null });
  }
});
