import { create } from 'zustand';
import { apiClient } from '@/api/client';
import { isServiceUnavailable } from '@/api/unavailable';
import { isRateLimited, retryAfterMs } from '@/api/rateLimit';
import { useSessionStore } from '@/stores/session';
import { t, useLangStore, type MessageKey } from '@/i18n';
import { clearLastOrder, loadLastOrder, saveLastOrder } from '@/stores/lastOrder';
import { newIdempotencyKey } from '@/utils/idempotency';
import { cartSource, loadAttempt, loadCart, saveAttempt, saveCart } from '@/stores/cartPersist';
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
  /** Set when `error` is one of our own sentences, so the view re-translates it on a language switch. */
  errorKey: MessageKey | null;
  /** The server refused ordering (licence/module): sending again cannot work, so the button locks. */
  orderLocked: boolean;
  /** A 429 just happened: the send button stays locked for Retry-After so taps cannot loop. */
  rateLimited: boolean;
  /** An earlier send was tried but never confirmed: it may already be in the kitchen. */
  pendingSent: boolean;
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

/**
 * One order attempt: the keys and progress are reused by every retry of the SAME cart, so a
 * timeout followed by a retry replays the server's cached create/send instead of opening a
 * second order. add-item has no server key, so `added` stops a retry from adding lines twice.
 * Kept in memory only: after a reload the guest starts a fresh attempt (shortcut: a reload
 * between create and send can leave one orphan order; upgrade by persisting the attempt).
 */
interface Attempt {
  sig: string;
  createKey: string;
  sendKey: string;
  /** One durable id per cart line: add-item is deduped by it on the server, so a lost response is safe to retry. */
  itemIds: string[];
  orderId: string | null;
  added: number;
  /** The lines this attempt covers, so a later cart edit can finish it before sending anything new. */
  lines?: GuestCartItem[];
  /** Set right before send-to-kitchen is first tried: from then on the kitchen may already have it. */
  sendStarted?: boolean;
  /** The last create/add-item call ended without a clear answer (no response or 5xx): the server may have written it. */
  unsure?: boolean;
}

/** No response or a 5xx: the write may or may not have happened. A 4xx is a clear refusal. */
const isAmbiguous = (err: unknown) => {
  const status = (err as { response?: { status?: number } } | null)?.response?.status;
  return !status || status >= 500;
};
let attempt: Attempt | null = null;
/** Set only around the 401 clearSession(): the cart and attempt are kept for the same table's re-scan. */
let keepForRescan = false;
let rateLimitTimer: ReturnType<typeof setTimeout> | undefined;

// Any change to the cart (lines, quantity, note, modifiers) yields a new signature, hence a new attempt.
const cartSignature = (items: GuestCartItem[]) =>
  JSON.stringify(items.map((i) => [i.id, i.productId, i.quantity, i.note, i.modifiers]));

const isConflict = (err: unknown) =>
  (err as { response?: { status?: number } } | null)?.response?.status === 409;

/** The server is still working on a request with this idempotency key (not a dead order). */
const isInProgress = (err: unknown) => {
  const d = (err as { response?: { data?: { message?: unknown; code?: unknown } } } | null)
    ?.response?.data;
  return (
    isConflict(err) &&
    (d?.message === 'IDEMPOTENCY_REQUEST_IN_PROGRESS' ||
      d?.code === 'IDEMPOTENCY_REQUEST_IN_PROGRESS')
  );
};

// 1 + 2 + 4 + 8 + 10 = 25 s of patience while the server finishes the same request.
const IN_PROGRESS_WAITS_MS = [1000, 2000, 4000, 8000, 10000];
/** Waits and repeats the SAME request (same key) while the server says it is still processing it. */
async function whileInProgress<T>(send: () => Promise<T>): Promise<T> {
  for (let i = 0; ; i++) {
    try {
      return await send();
    } catch (err) {
      if (!isInProgress(err) || i >= IN_PROGRESS_WAITS_MS.length) throw err;
      await new Promise((resolve) => setTimeout(resolve, IN_PROGRESS_WAITS_MS[i]));
    }
  }
}

/**
 * The cart minus what an earlier, already-sent order took. A line whose note or modifiers were
 * edited after the send cannot change what is cooking: it is not sent again and `changed` tells
 * the guest. Extra quantity on such a line still goes out as new units.
 */
function subtractLines(
  cart: GuestCartItem[],
  sent: GuestCartItem[]
): { rest: GuestCartItem[]; changed: boolean } {
  const byId = new Map(sent.map((l) => [l.id, l]));
  const inCart = new Set(cart.map((l) => l.id));
  const rest: GuestCartItem[] = [];
  // A sent line the guest has since deleted is also a change the old order cannot follow.
  let changed = sent.some((l) => !inCart.has(l.id));
  for (const line of cart) {
    const was = byId.get(line.id);
    if (!was) {
      rest.push(line);
      continue;
    }
    if (line.note !== was.note || JSON.stringify(line.modifiers) !== JSON.stringify(was.modifiers))
      changed = true;
    const extra = line.quantity - was.quantity;
    if (extra < 0) changed = true; // reduced after the send
    if (extra > 0) rest.push({ ...line, quantity: extra });
  }
  return { rest, changed };
}

/** The order's status when the server says it is voided, cancelled or closed; null for anything else or a failed call. */
async function deadOrderState(orderId: string): Promise<'voided' | 'cancelled' | 'closed' | null> {
  try {
    const r = await apiClient.get<{ orderStatus?: string }>(`/guest/orders/${orderId}/status`);
    const s = r.orderStatus;
    return s === 'voided' || s === 'cancelled' || s === 'closed' ? s : null;
  } catch {
    return null;
  }
}

// Every change to the attempt is mirrored to sessionStorage, so a reload cannot lose its keys.
const persistAttempt = () => {
  saveAttempt(cartSource(useSessionStore.getState().session), attempt);
  useCartStore.setState({ pendingSent: !!attempt?.sendStarted });
};

export const useCartStore = create<CartState>((set, get) => ({
  items: loadCart(cartSource(useSessionStore.getState().session)),
  isSubmitting: false,
  error: null,
  errorKey: null,
  orderLocked: false,
  rateLimited: false,
  pendingSent: !!loadAttempt(cartSource(useSessionStore.getState().session))?.sendStarted,
  // Restored after a reload so /poslato keeps tracking the order; null for another session.
  lastOrderId: loadLastOrder(cartSource(useSessionStore.getState().session)),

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

  clearError: () => set({ error: null, errorKey: null }),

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
    // One request chain in flight; a double tap must not start a second one.
    if (get().isSubmitting || get().rateLimited) return;
    const { items: cartItems } = get();
    const session = useSessionStore.getState().session;
    if (!session) return;
    attempt ??= loadAttempt(cartSource(session)) as Attempt | null;
    // An empty cart can still owe an answer: finish the earlier, possibly sent, order.
    if (cartItems.length === 0 && !attempt?.sendStarted) return;

    // The whole create -> add lines -> send chain for one attempt; every step replays with the
    // attempt's own keys, so running it again after a lost answer cannot make a second order.
    const run = async (a: Attempt, lines: GuestCartItem[]): Promise<string> => {
      if (!a.orderId) {
        let order: OrderCreateResponse;
        try {
          order = await whileInProgress(() =>
            apiClient.post<OrderCreateResponse>(
              '/orders',
              {
                locationId: session.locationId,
                tableId: session.tableId,
                type: 'dine_in',
                employeeId: session.employeeId,
              },
              { headers: { 'Idempotency-Key': a.createKey } }
            )
          );
        } catch (err) {
          a.unsure = a.unsure || isAmbiguous(err);
          persistAttempt();
          throw err;
        }
        a.orderId = order.id;
        a.unsure = false;
        persistAttempt();
      }
      const orderId = a.orderId;

      const firstLine = a.added; // a.added grows inside the loop
      for (const [index, item] of lines.slice(firstLine).entries()) {
        try {
          await apiClient.post(`/orders/${orderId}/items`, {
            id: a.itemIds[firstLine + index],
            productId: item.productId,
            productName: item.productName,
            quantity: item.quantity,
            unitPriceMinor: item.unitPriceMinor,
            modifiers: item.modifiers.map((m) => ({ ...m, quantity: 1 })),
            ...(item.note.trim() ? { note: item.note.trim() } : {}),
            employeeId: session.employeeId,
          });
        } catch (err) {
          a.unsure = a.unsure || isAmbiguous(err);
          persistAttempt();
          throw err;
        }
        a.unsure = false;
        a.added += 1;
        persistAttempt();
      }

      a.sendStarted = true;
      persistAttempt();
      await whileInProgress(() =>
        apiClient.post(
          `/orders/${orderId}/send-to-kitchen`,
          { employeeId: session.employeeId },
          { headers: { 'Idempotency-Key': a.sendKey } }
        )
      );
      return orderId;
    };

    attempt ??= loadAttempt(cartSource(session)) as Attempt | null;
    set({ isSubmitting: true, error: null, errorKey: null });
    try {
      // The guest changed the cart after an attempt whose answer never arrived: the server may
      // already have it in the kitchen. Finish THAT order first with its own keys (a replay if it
      // went through), then send only what is new -- a fresh order for the old lines would cook
      // them twice.
      const prev = attempt && attempt.sig !== cartSignature(cartItems) ? attempt : null;
      // Once the send was tried, or some lines were already added to the open order (an error such as
      // 401/429/503 stopped it before the send): those lines are on the table's bill, so the started
      // order is finished first. Before any line was added there is nothing on the server, so a
      // refused create is simply dropped and the new cart starts clean.
      if (prev?.lines && (prev.sendStarted || prev.added > 0 || prev.unsure)) {
        try {
          if (!prev.sendStarted) {
            // Nothing is in the kitchen yet: lines already added stay (they are on the bill), but a
            // line not added yet that the guest has since deleted or edited must not be revived.
            const cart = get().items;
            // The line at index `added` may have been written with its answer lost: keep it so the same
            // id is replayed (the server dedupes) and the guest is told; dropping it could leave it
            // on the bill uncharged-for or let it be added twice.
            const keep = prev.lines.map(
              (l, i) =>
                i < prev.added ||
                (prev.unsure && !!prev.orderId && i === prev.added) ||
                cart.some(
                  (c) =>
                    c.id === l.id &&
                    c.quantity === l.quantity &&
                    c.note === l.note &&
                    JSON.stringify(c.modifiers) === JSON.stringify(l.modifiers)
                )
            );
            prev.lines = prev.lines.filter((_, i) => keep[i]);
            prev.itemIds = prev.itemIds.filter((_, i) => keep[i]);
            persistAttempt();
          }
          if (prev.lines.length === 0) {
            // Create outcome unknown and every line is gone: nothing to finish, an empty order may exist.
            attempt = null;
            persistAttempt();
            throw Object.assign(new Error('nothing to finish'), { skipPrev: true });
          }
          const prevOrderId = await run(prev, prev.lines);
          attempt = null;
          persistAttempt();
          const source = cartSource(session);
          if (source) saveLastOrder(prevOrderId, source);
          const sub = subtractLines(get().items, prev.lines);
          const { rest } = sub;
          // An empty cart is the guest asking "did it go through?": nothing was edited, so no notice.
          const changed = sub.changed && cartItems.length > 0;
          // lastOrderId is set only when nothing else is left to do: it sends the guest to the
          // status page, which would hide the notice below and strand any unsent lines.
          set({ items: rest });
          if (changed) {
            set({
              isSubmitting: false,
              error: t('order.earlierSent'),
              errorKey: 'order.earlierSent',
            });
            return;
          }
          if (rest.length === 0) {
            set({ isSubmitting: false, lastOrderId: prevOrderId });
            return;
          }
        } catch (err) {
          // A definite refusal (400/404/422) means the old order never went out. If lines were
          // already added to it they are on the open bill, so a fresh order for the whole cart would
          // double them: keep the attempt and show the error instead. Only an order that is gone
          // (404) or one that never got a line is dropped.
          if ((err as { skipPrev?: boolean } | null)?.skipPrev) {
            // handled above: nothing was left to finish
          } else {
            const status = (err as { response?: { status?: number } } | null)?.response?.status;
            if (!status || ![400, 404, 422].includes(status)) throw err;
            if (status !== 404 && (prev.added > 0 || prev.sendStarted)) {
              // A 400 also comes back for an order that was voided, cancelled or closed meanwhile.
              // Ask the server (the same status call the tracker uses) instead of guessing by text:
              // a dead order is dropped so the guest is not stuck finishing it forever.
              const dead =
                status === 400 && prev.orderId ? await deadOrderState(prev.orderId) : null;
              if (!dead) throw err;
              attempt = null;
              persistAttempt();
              if (dead === 'closed') {
                // A closed order may already be paid: lines that were written to it (and the one whose
                // answer was lost) are NOT put on a new order. They leave the cart, and the guest is
                // sent to the waiter instead of being asked to order again.
                const onDead = new Set(
                  prev.lines
                    .filter((_, i) => i < prev.added || (prev.unsure && i === prev.added))
                    .map((l) => l.id)
                );
                set({
                  items: get().items.filter((l) => !onDead.has(l.id)),
                  isSubmitting: false,
                  error: t('order.earlierClosedWaiter'),
                  errorKey: 'order.earlierClosedWaiter',
                });
                return;
              }
              set({
                isSubmitting: false,
                error: t('order.earlierClosed'),
                errorKey: 'order.earlierClosed',
              });
              return;
            }
            attempt = null;
            persistAttempt();
            if (get().items.length === 0) {
              set({ isSubmitting: false });
              return;
            }
          }
        }
      }

      const items = get().items;
      const sig = cartSignature(items);
      if (!attempt || attempt.sig !== sig) {
        attempt = {
          sig,
          createKey: newIdempotencyKey(),
          sendKey: newIdempotencyKey(),
          itemIds: items.map(() => newIdempotencyKey()),
          orderId: null,
          added: 0,
          lines: items,
        };
      }
      persistAttempt();
      const orderId = await run(attempt, items);

      attempt = null;
      persistAttempt();
      const source = cartSource(session);
      if (source) saveLastOrder(orderId, source);
      set({ items: [], isSubmitting: false, lastOrderId: orderId });
    } catch (err) {
      // The server's own (Serbian) sentence when it gave one -- e.g. „Porudžbinu sada vodi
      // konobar — pozovite konobara“ once a till has taken the table over; the "Pozovi
      // konobara" button keeps working. Axios's own English text is never shown to a guest.
      // The server's sentences are Serbian only and carry no code to map, so other languages get
      // the generic text rather than a Serbian sentence in the middle of an English page.
      // The guest session ended mid-order (token expired, table closed or taken over). Back to the
      // scan screen, as the waiter/bill buttons do. An earlier send may have gone through with its
      // answer lost, so the cart and the attempt (keys, sendStarted) stay in sessionStorage under
      // tenant:table: after a re-scan the same keys finish that order instead of cooking it twice.
      if ((err as { response?: { status?: number } } | null)?.response?.status === 401) {
        set({ isSubmitting: false });
        keepForRescan = true;
        try {
          useSessionStore.getState().clearSession();
        } finally {
          keepForRescan = false;
        }
        return;
      }
      if (isServiceUnavailable(err)) {
        // Not retryable and the server text is a technical English sentence: say so plainly.
        set({
          isSubmitting: false,
          error: t('unavailable.order'),
          errorKey: 'unavailable.order',
          orderLocked: true,
        });
        return;
      }
      // 429: nothing was created or changed; keep the attempt so the retry replays the same keys.
      if (isRateLimited(err)) {
        clearTimeout(rateLimitTimer);
        rateLimitTimer = setTimeout(() => set({ rateLimited: false }), retryAfterMs(err));
        set({
          isSubmitting: false,
          rateLimited: true,
          error: t('order.retry.rateLimited'),
          errorKey: 'order.retry.rateLimited',
        });
        return;
      }
      // 409: the order itself is dead (bill already paid, taken over by a till, ...). Resuming it
      // after a reload would keep the guest on it with an unchanged cart, so the next tap starts
      // a fresh order; the cart stays.
      if (isConflict(err) && !isInProgress(err)) {
        attempt = null;
        persistAttempt();
      }
      const httpStatus = (err as { response?: { status?: number } } | null)?.response?.status;
      // Only a 4xx carries a sentence meant for the guest. A 5xx body is Nest's English default
      // ("Internal server error") or a proxy page, so it never reaches the screen.
      const fromServer =
        useLangStore.getState().lang === 'sr' &&
        !(httpStatus && httpStatus >= 500) &&
        !isInProgress(err)
          ? serverMessage(err)
          : undefined;
      // No response at all (offline, timeout, dropped): the outcome is unknown, so keep the attempt
      // and say a retry is safe. Same keys go out next time.
      // A request still running on the server (same key) is an unknown outcome too: retry is safe.
      const noResponse = !(err as { response?: unknown } | null)?.response || isInProgress(err);
      const errorKey: MessageKey = noResponse
        ? 'order.retry.network'
        : httpStatus && httpStatus >= 500
          ? 'order.retry.server'
          : 'cart.submitFailed';
      set({
        isSubmitting: false,
        error: fromServer ?? t(errorKey),
        errorKey: fromServer ? null : errorKey,
      });
    }
  },

  reset: () => {
    clearTimeout(rateLimitTimer);
    attempt = null;
    persistAttempt();
    clearLastOrder();
    set({
      items: [],
      error: null,
      errorKey: null,
      orderLocked: false,
      rateLimited: false,
      lastOrderId: null,
    });
  },
}));

const CLEAN_REFUSAL = { error: null, errorKey: null, orderLocked: false } as const;

// The session ended (401, re-scan, other table): the remembered order is not this guest's any more.
useSessionStore.subscribe((state) => {
  if (!state.session) {
    if (keepForRescan) {
      useCartStore.setState({ ...CLEAN_REFUSAL });
      return;
    }
    clearLastOrder();
    useCartStore.setState({ lastOrderId: null, items: [], ...CLEAN_REFUSAL });
    attempt = null;
    saveAttempt(null, null);
  } else {
    // Reload this table's attempt from storage (a kept one survives a 401), never another table's.
    attempt = null;
    // A different table/tenant gets an empty cart; the same one gets its saved lines back.
    // A new session may belong to a restaurant whose licence is back, so a refusal does not carry over.
    useCartStore.setState({
      items: loadCart(cartSource(state.session)),
      // Same table in this tab: the guest scanned again and keeps their own unfinished order;
      // another table or tenant starts clean.
      lastOrderId: loadLastOrder(cartSource(state.session)),
      ...CLEAN_REFUSAL,
    });
  }
});

// Persist the cart per table/tenant so a reload or a dropped connection never loses it.
useCartStore.subscribe((state, prev) => {
  if (state.items !== prev.items)
    saveCart(cartSource(useSessionStore.getState().session), state.items);
});
