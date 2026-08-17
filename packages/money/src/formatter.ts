/**
 * Money Formatter
 *
 * Formats monetary values for display with currency and locale support.
 */

import { Money, CurrencyCode } from '@pos/contracts';
import { CURRENCY_REGISTRY } from './currency.js';
import { toMajor } from './money.js';

/**
 * Formatting options
 */
export interface FormatOptions {
  /** Include currency symbol (default: true) */
  readonly symbol?: boolean;
  /** Append ISO currency code (default: false) */
  readonly code?: boolean;
  /** Number of decimal places (defaults to currency minor unit digits) */
  readonly decimals?: number;
  /** Use thousands separators (default: true) */
  readonly thousandsSeparator?: boolean;
  /** Use accounting format - negative amounts in parentheses (default: false) */
  readonly accounting?: boolean;
}

/**
 * Formats a Money value for display
 *
 * @example
 * format(money(1999, 'EUR'));       // "19,99 €"
 * format(money(-500, 'USD'));       // "-$5.00"
 * format(money(150000, 'RSD'), { code: true }); // "1.500,00 din. RSD"
 */
export function format(value: Money, options?: FormatOptions): string {
  const currency = CURRENCY_REGISTRY[value.currency_code];
  const decimals = options?.decimals ?? currency.minorUnitDigits;

  let numberStr = formatNumber(toMajor(value), decimals, value.currency_code, {
    thousandsSeparator: options?.thousandsSeparator !== false,
  });

  // Accounting format for negatives
  if (options?.accounting && value.amount_minor < 0) {
    numberStr = `(${numberStr.replace('-', '')})`;
  }

  let symbol = '';
  if (options?.symbol !== false) {
    symbol = currency.symbol;
  }

  let result: string;
  if (currency.symbolPosition === 'before') {
    result = `${symbol}${symbol ? ' ' : ''}${numberStr}`.trim();
  } else {
    result = `${numberStr}${symbol ? ' ' : ''}${symbol}`.trim();
  }

  if (options?.code) {
    result = `${result} ${value.currency_code}`;
  }

  return result;
}

/**
 * Formats Money for a receipt (compact, symbol only)
 */
export function formatReceipt(value: Money): string {
  return format(value, { symbol: true, code: false, thousandsSeparator: true });
}

/**
 * Formats Money in accounting form (negative in parentheses)
 */
export function formatAccounting(value: Money): string {
  return format(value, { accounting: true });
}

/**
 * Formats Money as plain number without symbol (for internal displays)
 */
export function formatNumberPlain(value: Money): string {
  return format(value, { symbol: false, code: false });
}

/**
 * Internal: formats a numeric amount with the currency's separators
 */
function formatNumber(
  amount: number,
  decimals: number,
  currencyCode: CurrencyCode,
  options: { thousandsSeparator: boolean }
): string {
  const currency = CURRENCY_REGISTRY[currencyCode];

  const fixed = Math.abs(amount).toFixed(decimals);
  const [intPart, fracPart] = fixed.split('.');

  let intFormatted = intPart as string;
  if (options.thousandsSeparator && intFormatted.length > 3) {
    intFormatted = intFormatted.replace(/\B(?=(\d{3})+(?!\d))/g, currency.thousandsSeparator);
  }

  const sign = amount < 0 ? '-' : '';
  const result = fracPart
    ? `${intFormatted}${currency.decimalSeparator}${fracPart}`
    : intFormatted;

  return `${sign}${result}`;
}
