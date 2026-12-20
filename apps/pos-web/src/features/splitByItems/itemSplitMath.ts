import { splitShares } from '../payment/paymentMath';

/**
 * Split-by-items arithmetic (screen "kasa B3"). Pure integer minor units, like paymentMath.ts:
 * every figure ends up booked on a payment, so a float here would be a real money defect.
 *
 * The balance shape mirrors GET /orders/:id/item-balances (order.controller.ts).
 */
export interface ItemBalance {
  orderItemId: string;
  lineTotalMinor: number;
  allocatedMinor: number;
  remainingMinor: number;
}

/** How one line is taken by the payer at the till: all of what is left, or one of N shares of it. */
export type LineClaim = { kind: 'all' } | { kind: 'share'; parts: number; index: number };

/** orderItemId -> claim. A line that is absent is not part of this payment. */
export type Selection = Readonly<Record<string, LineClaim>>;

export interface Allocation {
  orderItemId: string;
  amountMinor: number;
}

export const MIN_ITEM_PARTS = 2;
export const MAX_ITEM_PARTS = 20;

/**
 * One tap on "+" or "−" of the share stepper. Whole line is one part, so "+" from it gives 2
 * parts and "−" from 2 parts gives the whole line again; the count is capped at MAX_ITEM_PARTS.
 */
export function stepParts(current: LineClaim, delta: 1 | -1): LineClaim {
  const parts = current.kind === 'share' ? current.parts : 1;
  const next = Math.min(MAX_ITEM_PARTS, Math.max(1, parts + delta));
  return next < MIN_ITEM_PARTS ? { kind: 'all' } : { kind: 'share', parts: next, index: 0 };
}

/**
 * Offline fallback: the same balances the cloud would return, computed from the lines of the
 * bill and the allocations already booked on this till. Clamped at zero so a stale line can
 * never show a negative remainder.
 */
export function localBalances(
  lines: ReadonlyArray<{ orderItemId: string; lineTotalMinor: number }>,
  booked: ReadonlyArray<Allocation>
): ItemBalance[] {
  const paid = new Map<string, number>();
  for (const a of booked) paid.set(a.orderItemId, (paid.get(a.orderItemId) ?? 0) + a.amountMinor);
  return lines.map((line) => {
    const allocatedMinor = Math.min(paid.get(line.orderItemId) ?? 0, line.lineTotalMinor);
    return {
      orderItemId: line.orderItemId,
      lineTotalMinor: line.lineTotalMinor,
      allocatedMinor,
      remainingMinor: line.lineTotalMinor - allocatedMinor,
    };
  });
}

/**
 * What a claim is worth on a line. A share is a share of what is STILL owed, so a guest who
 * already paid part of the line leaves the others an even split of the rest. The indivisible
 * para goes to the first shares, as in splitShares().
 */
export function claimAmount(balance: ItemBalance, claim: LineClaim): number {
  if (claim.kind === 'all') return balance.remainingMinor;
  const shares = splitShares(balance.remainingMinor, claim.parts);
  return shares[Math.min(Math.max(claim.index, 0), claim.parts - 1)] ?? 0;
}

/** The allocations to send with the payment. Lines with nothing left are dropped. */
export function buildAllocations(
  balances: ReadonlyArray<ItemBalance>,
  selection: Selection
): Allocation[] {
  const out: Allocation[] = [];
  for (const balance of balances) {
    const claim = selection[balance.orderItemId];
    if (!claim) continue;
    const amountMinor = claimAmount(balance, claim);
    if (amountMinor > 0) out.push({ orderItemId: balance.orderItemId, amountMinor });
  }
  return out;
}

export function selectionTotal(balances: ReadonlyArray<ItemBalance>, selection: Selection): number {
  return buildAllocations(balances, selection).reduce((sum, a) => sum + a.amountMinor, 0);
}

/** Sum of what is still owed on the bill: the number the cashier checks the last payer against. */
export function billRemaining(balances: ReadonlyArray<ItemBalance>): number {
  return balances.reduce((sum, b) => sum + b.remainingMinor, 0);
}
