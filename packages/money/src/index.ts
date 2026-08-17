/**
 * @pos/money
 *
 * Money handling for the Ugostiteljski POS system.
 * All arithmetic works on integer minor units to avoid floating-point errors.
 */

// Re-export Money type and base type
export type { Money } from '@pos/contracts';
export type { CurrencyCode } from '@pos/contracts';

// Money Value Object
export {
  fromMinor,
  fromMajor,
  zero,
  add,
  subtract,
  multiply,
  divide,
  distribute,
  allocate,
  abs,
  negate,
  equals,
  compare,
  isLessThan,
  isLessThanOrEqual,
  isGreaterThan,
  isGreaterThanOrEqual,
  isZero,
  isPositive,
  isNegative,
  max,
  min,
  toMajor,
  toMinor,
  roundToMinor,
  round,
  MoneyError,
  type RoundingMode,
  type MoneyErrorCode,
} from './money.js';

// Currency
export {
  CURRENCY_REGISTRY,
  getCurrency,
  getMinorUnitMultiplier,
  isSupportedCurrency,
  getSupportedCurrencies,
  type Currency,
} from './currency.js';

// Formatting
export {
  format,
  formatReceipt,
  formatAccounting,
  formatNumberPlain,
  type FormatOptions,
} from './formatter.js';
