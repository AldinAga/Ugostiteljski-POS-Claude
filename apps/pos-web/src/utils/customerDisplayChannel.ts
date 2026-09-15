/**
 * Mirrors the cashier's current cart to a second screen (a customer display) running as
 * another window/tab on the SAME terminal -- the common real hardware setup this targets is
 * one PC with an extended second monitor facing the guest, not a separate networked device.
 * `BroadcastChannel` is same-origin and same-browser by design, which is exactly that shape:
 * no backend round trip, no auth, nothing to configure, and it carries zero payment or
 * account data -- only what the guest can already see on the register during order entry.
 *
 * Feature-detected rather than assumed: on a browser without BroadcastChannel support this
 * degrades to a no-op sender and a display page that just never receives updates, not a crash.
 */

const CHANNEL_NAME = 'pos-customer-display';

export interface CustomerDisplaySnapshot {
  tableLabel: string | null;
  items: Array<{ id: string; productName: string; quantity: number; lineTotalMinor: number }>;
  totalMinor: number;
  currency: string;
}

function openChannel(): BroadcastChannel | null {
  if (typeof BroadcastChannel === 'undefined') return null;
  try {
    return new BroadcastChannel(CHANNEL_NAME);
  } catch {
    return null;
  }
}

let senderChannel: BroadcastChannel | null | undefined;

/** Called from the cart store on every relevant change -- see stores/cart.ts. */
export function publishCustomerDisplaySnapshot(snapshot: CustomerDisplaySnapshot): void {
  if (senderChannel === undefined) senderChannel = openChannel();
  senderChannel?.postMessage(snapshot);
}

/** Called once from CustomerDisplayPage. Returns an unsubscribe function. */
export function subscribeToCustomerDisplay(
  onSnapshot: (snapshot: CustomerDisplaySnapshot) => void
): () => void {
  const channel = openChannel();
  if (!channel) return () => {};
  const handler = (event: MessageEvent<CustomerDisplaySnapshot>) => onSnapshot(event.data);
  channel.addEventListener('message', handler);
  return () => {
    channel.removeEventListener('message', handler);
    channel.close();
  };
}
