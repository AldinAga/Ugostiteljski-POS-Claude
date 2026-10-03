import type { IssueFiscalInvoicePayment } from '@/services/fiscal';

/**
 * Split-bill and tender arithmetic for the payment screen. Pure functions over integer minor
 * units only — every figure here ends up either booked on the gateway or printed on a fiscal
 * receipt, so a float anywhere would be a real money defect.
 */

function assertNonNegativeInteger(value: number, name: string): void {
  if (!Number.isInteger(value) || value < 0) {
    throw new RangeError(`${name} must be a non-negative integer, got ${value}`);
  }
}

/**
 * Splits `remainingMinor` into `parts` shares that always add up to it exactly. The
 * indivisible remainder goes one minor unit at a time to the FIRST shares, so the spread is
 * at most one para and the first guests absorb it (10000 / 3 -> 3334, 3333, 3333).
 */
export function splitShares(remainingMinor: number, parts: number): number[] {
  assertNonNegativeInteger(remainingMinor, 'remainingMinor');
  if (!Number.isInteger(parts) || parts < 1) {
    throw new RangeError(`parts must be an integer >= 1, got ${parts}`);
  }
  const base = Math.floor(remainingMinor / parts);
  const extra = remainingMinor % parts;
  return Array.from({ length: parts }, (_, i) => base + (i < extra ? 1 : 0));
}

/**
 * The share to suggest to the NEXT guest, recomputed from what is actually still owed rather
 * than from the original split. A guest who pays a custom amount (50,00 instead of 33,34)
 * therefore rebalances everyone after them instead of leaving the last guest with the
 * difference. Rounds up so the suggestion is always the first element of splitShares(), and
 * is clamped so it can never exceed the debt.
 */
export function nextShare(remainingMinor: number, partsLeft: number): number {
  assertNonNegativeInteger(remainingMinor, 'remainingMinor');
  const parts = Math.max(1, Math.floor(partsLeft));
  return Math.min(Math.ceil(remainingMinor / parts), remainingMinor);
}

/**
 * Cash handed over vs cash booked. Only the amount due is ever recorded as the payment; the
 * surplus is change that goes straight back to the guest. Booking the tendered amount would
 * inflate revenue, over-close the order and put the change on the fiscal receipt.
 */
export function cashBooking(
  tenderedMinor: number,
  dueMinor: number
): { bookedMinor: number; changeMinor: number } {
  return {
    bookedMinor: Math.min(tenderedMinor, dueMinor),
    changeMinor: Math.max(tenderedMinor - dueMinor, 0),
  };
}

const LAST4_PATTERN = /^\d{4}$/;
const AUTH_CODE_PATTERN = /^[A-Z0-9]{1,12}$/;
/** Matches the gateway's `reference` column limit (order-routes.ts: maxLength 150). */
const MAX_REFERENCE_LENGTH = 150;

/**
 * The `reference` stored on a card payment. The terminal is standalone, so these two fields
 * are whatever the cashier reads off its slip — both optional, and a malformed one is dropped
 * rather than stored, because a wrong "last 4" is worse than none when a guest disputes a charge.
 */
export function buildCardReference(input: { last4?: string; authCode?: string }): string {
  let reference = 'kartica';
  const last4 = input.last4?.trim() ?? '';
  if (LAST4_PATTERN.test(last4)) reference += `;last4=${last4}`;
  const authCode = input.authCode?.trim().toUpperCase() ?? '';
  if (AUTH_CODE_PATTERN.test(authCode)) reference += `;auth=${authCode}`;
  return reference.slice(0, MAX_REFERENCE_LENGTH);
}

// The till itself only takes cash and card. The rest arrive on a QR bill adopted from the cloud,
// where the guest may have paid part online, by voucher or by transfer before the till took it
// over; each cloud method is mapped explicitly to the fiscal type that describes it. ESIR treats
// an online card payment as Card.
const FISCAL_TYPE_BY_METHOD = {
  cash: 'Cash',
  card: 'Card',
  voucher: 'Voucher',
  bank_transfer: 'WireTransfer',
  online: 'Card',
  other: 'Other',
} as const;
const FISCAL_ORDER: ReadonlyArray<IssueFiscalInvoicePayment['paymentType']> = [
  'Cash',
  'Card',
  'Voucher',
  'WireTransfer',
  'Other',
];

/**
 * Collapses the order's captured payments into the fiscal invoice's tender list: one line per
 * tender type, Cash first. A method missing from FISCAL_TYPE_BY_METHOD throws — guessing a
 * type for it would issue a legally wrong receipt.
 */
export function toFiscalPayments(
  payments: Array<{ methodType: string; amountMinor: number }>
): IssueFiscalInvoicePayment[] {
  const totals = new Map<IssueFiscalInvoicePayment['paymentType'], number>();
  for (const payment of payments) {
    // hasOwn, not a bare index: 'constructor' or 'toString' would otherwise resolve to a
    // prototype function and slip past the check.
    const paymentType = Object.hasOwn(FISCAL_TYPE_BY_METHOD, payment.methodType)
      ? FISCAL_TYPE_BY_METHOD[payment.methodType as keyof typeof FISCAL_TYPE_BY_METHOD]
      : undefined;
    if (!paymentType) {
      throw new Error(`Način plaćanja "${payment.methodType}" nije podržan za fiskalni račun`);
    }
    totals.set(paymentType, (totals.get(paymentType) ?? 0) + payment.amountMinor);
  }
  return FISCAL_ORDER.filter((type) => (totals.get(type) ?? 0) > 0).map((type) => ({
    paymentType: type,
    amountMinor: totals.get(type)!,
  }));
}
