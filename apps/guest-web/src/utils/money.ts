import { fromMinor, format } from '@platform/money';
import type { CurrencyCode } from '@platform/money';

export function formatMinor(amountMinor: number, currencyCode: string): string {
  return format(fromMinor(amountMinor, currencyCode as CurrencyCode));
}
