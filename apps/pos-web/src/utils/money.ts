import { fromMinor, format } from '@platform/money';
import type { CurrencyCode } from '@platform/money';

/**
 * Formats a minor-unit integer amount (e.g. 150000 => "1.500,00 din.") for
 * display.
 */
export function formatMinor(amountMinor: number, currencyCode: string): string {
  return format(fromMinor(amountMinor, currencyCode as CurrencyCode));
}

/**
 * Formats a modifier's price delta with an explicit sign (e.g. "+150,00" or
 * "-50,00"): positive deltas are prefixed with "+", negative ones already
 * carry Intl's own minus sign from `format`/`formatMinor`, so only the "+"
 * needs adding here. Used for modifier chips (e.g. "Bez sira -50,00"), which
 * must show both surcharges and discounts, not just amounts above zero.
 */
export function formatModifierDelta(amountMinor: number, currencyCode: string): string {
  const formatted = formatMinor(amountMinor, currencyCode);
  return amountMinor > 0 ? `+${formatted}` : formatted;
}
