/**
 * Money Value Object
 *
 * Stores monetary values as minor units (integer) to avoid floating-point precision issues.
 * All amounts are stored in the smallest currency unit (e.g., cents for USD/EUR, para for RSD).
 */

/**
 * Branded money amount type - ensures type safety
 */
export type MoneyAmount = number & { readonly __brand: 'MoneyAmount' };

/**
 * ISO 4217 currency codes supported by the system
 */
export type CurrencyCode =
  | 'RSD' // Serbian Dinar (no minor units, but we treat para as minor)
  | 'EUR' // Euro
  | 'USD' // US Dollar
  | 'GBP' // British Pound
  | 'CHF' // Swiss Franc
  | 'HRK' // Croatian Kuna (legacy support)
  | 'BAM'; // Bosnia-Herzegovina Convertible Mark

/**
 * Currency metadata
 */
export interface CurrencyInfo {
  readonly code: CurrencyCode;
  readonly minorUnitDigits: number;
  readonly symbol: string;
  readonly name: string;
}

/**
 * Currency metadata registry
 */
export const CURRENCIES: Readonly<Record<CurrencyCode, CurrencyInfo>> = {
  RSD: {
    code: 'RSD',
    minorUnitDigits: 2,
    symbol: 'din.',
    name: 'Serbian Dinar',
  },
  EUR: {
    code: 'EUR',
    minorUnitDigits: 2,
    symbol: '€',
    name: 'Euro',
  },
  USD: {
    code: 'USD',
    minorUnitDigits: 2,
    symbol: '$',
    name: 'US Dollar',
  },
  GBP: {
    code: 'GBP',
    minorUnitDigits: 2,
    symbol: '£',
    name: 'British Pound',
  },
  CHF: {
    code: 'CHF',
    minorUnitDigits: 2,
    symbol: 'CHF',
    name: 'Swiss Franc',
  },
  HRK: {
    code: 'HRK',
    minorUnitDigits: 2,
    symbol: 'kn',
    name: 'Croatian Kuna',
  },
  BAM: {
    code: 'BAM',
    minorUnitDigits: 2,
    symbol: 'KM',
    name: 'Bosnia-Herzegovina Convertible Mark',
  },
} as const;

/**
 * Money value object - immutable representation of monetary amounts
 */
export interface Money {
  readonly amount_minor: number;
  readonly currency_code: CurrencyCode;
}

/**
 * Creates a Money value from minor units
 */
export function money(amountMinor: number, currencyCode: CurrencyCode): Money {
  if (!Number.isInteger(amountMinor)) {
    throw new Error('Amount must be an integer (minor units)');
  }
  if (amountMinor < 0) {
    // We allow zero and negative for refunds/adjustments
    // Validation for business rules should happen at the domain level
  }
  return Object.freeze({
    amount_minor: amountMinor,
    currency_code: currencyCode,
  });
}

/**
 * Creates a Money value from major units (e.g., dollars, euros)
 * Converts to minor units using the currency's minor unit digits
 */
export function moneyFromMajor(majorAmount: number, currencyCode: CurrencyCode): Money {
  const currency = CURRENCIES[currencyCode];
  const multiplier = Math.pow(10, currency.minorUnitDigits);
  const minorAmount = Math.round(majorAmount * multiplier);
  return money(minorAmount, currencyCode);
}

/**
 * Returns the amount in major units (for display)
 */
export function toMajor(m: Money): number {
  const currency = CURRENCIES[m.currency_code];
  const divisor = Math.pow(10, currency.minorUnitDigits);
  return m.amount_minor / divisor;
}

/**
 * Adds two Money values (must be same currency)
 */
export function add(a: Money, b: Money): Money {
  if (a.currency_code !== b.currency_code) {
    throw new Error(`Cannot add different currencies: ${a.currency_code} and ${b.currency_code}`);
  }
  return money(a.amount_minor + b.amount_minor, a.currency_code);
}

/**
 * Subtracts two Money values (must be same currency)
 */
export function subtract(a: Money, b: Money): Money {
  if (a.currency_code !== b.currency_code) {
    throw new Error(
      `Cannot subtract different currencies: ${a.currency_code} and ${b.currency_code}`
    );
  }
  return money(a.amount_minor - b.amount_minor, a.currency_code);
}

/**
 * Multiplies Money by a factor
 */
export function multiply(m: Money, factor: number): Money {
  return money(Math.round(m.amount_minor * factor), m.currency_code);
}

/**
 * Divides Money by a factor
 */
export function divide(m: Money, divisor: number): Money {
  return money(Math.round(m.amount_minor / divisor), m.currency_code);
}

/**
 * Checks if two Money values are equal
 */
export function equals(a: Money, b: Money): boolean {
  return a.amount_minor === b.amount_minor && a.currency_code === b.currency_code;
}

/**
 * Checks if Money is zero
 */
export function isZero(m: Money): boolean {
  return m.amount_minor === 0;
}

/**
 * Checks if Money is positive
 */
export function isPositive(m: Money): boolean {
  return m.amount_minor > 0;
}

/**
 * Checks if Money is negative
 */
export function isNegative(m: Money): boolean {
  return m.amount_minor < 0;
}

/**
 * Returns the absolute value of Money
 */
export function abs(m: Money): Money {
  return money(Math.abs(m.amount_minor), m.currency_code);
}

/**
 * Negates the Money value
 */
export function negate(m: Money): Money {
  return money(-m.amount_minor, m.currency_code);
}

/**
 * Zero Money for a given currency
 */
export function zero(currencyCode: CurrencyCode): Money {
  return money(0, currencyCode);
}

/**
 * Maximum of two Money values (same currency)
 */
export function max(a: Money, b: Money): Money {
  if (a.currency_code !== b.currency_code) {
    throw new Error('Cannot compare different currencies');
  }
  return a.amount_minor >= b.amount_minor ? a : b;
}

/**
 * Minimum of two Money values (same currency)
 */
export function min(a: Money, b: Money): Money {
  if (a.currency_code !== b.currency_code) {
    throw new Error('Cannot compare different currencies');
  }
  return a.amount_minor <= b.amount_minor ? a : b;
}
