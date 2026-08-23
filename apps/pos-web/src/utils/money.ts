import { fromMinor, format } from '@pos/money';
import type { CurrencyCode } from '@pos/money';

/**
 * Formats a minor-unit integer amount (e.g. 150000 => "1.500,00 din.") for
 * display.
 */
export function formatMinor(amountMinor: number, currencyCode: string): string {
  return format(fromMinor(amountMinor, currencyCode as CurrencyCode));
}
