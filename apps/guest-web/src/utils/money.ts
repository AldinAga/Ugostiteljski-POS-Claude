import { fromMinor, format } from '@pos/money';
import type { CurrencyCode } from '@pos/money';

export function formatMinor(amountMinor: number, currencyCode: string): string {
  return format(fromMinor(amountMinor, currencyCode as CurrencyCode));
}
