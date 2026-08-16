/**
 * Money Value Object
 *
 * Rich money handling with arithmetic, comparison, and formatting.
 * All operations maintain precision by working with integers (minor units).
 */

import { CurrencyCode, Money } from '@pos/contracts';
import { CURRENCY_REGISTRY, getMinorUnitMultiplier, Currency } from './currency';

// Re-export Money type from contracts
export type { Money } from '@pos/contracts';

/**
 * Creates a Money value from minor units (smallest currency unit)
 */
export function fromMinor(amountMinor: number, currency: CurrencyCode): Money {
  if (!Number.isInteger(amountMinor)) {
    throw new MoneyError('Amount must be an integer (minor units)', 'INVALID_AMOUNT');
  }
  if (!Number.isFinite(amountMinor)) {
    throw new MoneyError('Amount must be finite', 'INVALID_AMOUNT');
  }
  // Use BigInt-compatible range check
  if (Math.abs(amountMinor) > Number.MAX_SAFE_INTEGER) {
    throw new MoneyError('Amount exceeds safe integer range', 'AMOUNT_TOO_LARGE');
  }

  return Object.freeze({
    amount_minor: amountMinor,
    currency_code: currency,
  });
}

/**
 * Creates a Money value from major units (e.g., 19.99 EUR)
 */
export function fromMajor(amountMajor: number, currency: CurrencyCode): Money {
  if (!Number.isFinite(amountMajor)) {
    throw new MoneyError('Amount must be finite', 'INVALID_AMOUNT');
  }

  const multiplier = getMinorUnitMultiplier(currency);
  const amountMinor = Math.round(amountMajor * multiplier);

  return fromMinor(amountMinor, currency);
}

/**
 * Creates zero Money for a currency
 */
export function zero(currency: CurrencyCode): Money {
  return fromMinor(0, currency);
}

// ============================================================================
// Arithmetic Operations
// ============================================================================

/**
 * Adds two Money values (same currency required)
 */
export function add(a: Money, b: Money): Money {
  assertSameCurrency(a, b);
  return fromMinor(a.amount_minor + b.amount_minor, a.currency_code);
}

/**
 * Subtracts two Money values (same currency required)
 */
export function subtract(a: Money, b: Money): Money {
  assertSameCurrency(a, b);
  return fromMinor(a.amount_minor - b.amount_minor, a.currency_code);
}

/**
 * Multiplies Money by a numeric factor
 */
export function multiply(money: Money, factor: number): Money {
  if (!Number.isFinite(factor)) {
    throw new MoneyError('Factor must be finite', 'INVALID_FACTOR');
  }
  return fromMinor(Math.round(money.amount_minor * factor), money.currency_code);
}

/**
 * Divides Money by a numeric divisor
 */
export function divide(money: Money, divisor: number): Money {
  if (!Number.isFinite(divisor)) {
    throw new MoneyError('Divisor must be finite', 'INVALID_DIVISOR');
  }
  if (divisor === 0) {
    throw new MoneyError('Division by zero', 'DIVISION_BY_ZERO');
  }
  return fromMinor(Math.round(money.amount_minor / divisor), money.currency_code);
}

/**
 * Distributes Money into N equal parts (handles remainders)
 * Returns an array where the sum equals the original amount
 */
export function distribute(money: Money, parts: number): readonly Money[] {
  if (parts <= 0) {
    throw new MoneyError('Parts must be positive', 'INVALID_PARTS');
  }
  if (!Number.isInteger(parts)) {
    throw new MoneyError('Parts must be an integer', 'INVALID_PARTS');
  }

  const baseAmount = Math.floor(money.amount_minor / parts);
  const remainder = money.amount_minor % parts;

  const result: Money[] = [];
  for (let i = 0; i < parts; i++) {
    // Distribute remainder to first N items
    const amount = baseAmount + (i < remainder ? 1 : 0);
    result.push(fromMinor(amount, money.currency_code));
  }

  return Object.freeze(result);
}

/**
 * Allocates Money according to ratios (for splitting bills)
 * The sum of allocations equals the original amount
 */
export function allocate(money: Money, ratios: readonly number[]): readonly Money[] {
  if (ratios.length === 0) {
    throw new MoneyError('Ratios cannot be empty', 'INVALID_RATIOS');
  }

  const totalRatio = ratios.reduce((sum, r) => sum + r, 0);
  if (totalRatio <= 0) {
    throw new MoneyError('Total ratio must be positive', 'INVALID_RATIOS');
  }

  let remaining = money.amount_minor;
  const result: Money[] = [];

  for (let i = 0; i < ratios.length; i++) {
    const isLast = i === ratios.length - 1;
    let amount: number;

    if (isLast) {
      // Last item gets remainder to ensure sum equals original
      amount = remaining;
    } else {
      amount = Math.round((money.amount_minor * ratios[i]) / totalRatio);
      remaining -= amount;
    }

    result.push(fromMinor(amount, money.currency_code));
  }

  return Object.freeze(result);
}

/**
 * Returns the absolute value
 */
export function abs(money: Money): Money {
  return fromMinor(Math.abs(money.amount_minor), money.currency_code);
}

/**
 * Negates the value
 */
export function negate(money: Money): Money {
  return fromMinor(-money.amount_minor, money.currency_code);
}

// ============================================================================
// Comparison Operations
// ============================================================================

/**
 * Checks if two Money values are equal
 */
export function equals(a: Money, b: Money): boolean {
  return a.amount_minor === b.amount_minor && a.currency_code === b.currency_code;
}

/**
 * Compares two Money values (same currency required)
 * Returns: negative if a < b, 0 if equal, positive if a > b
 */
export function compare(a: Money, b: Money): number {
  assertSameCurrency(a, b);
  return a.amount_minor - b.amount_minor;
}

/**
 * Checks if a < b
 */
export function isLessThan(a: Money, b: Money): boolean {
  return compare(a, b) < 0;
}

/**
 * Checks if a <= b
 */
export function isLessThanOrEqual(a: Money, b: Money): boolean {
  return compare(a, b) <= 0;
}

/**
 * Checks if a > b
 */
export function isGreaterThan(a: Money, b: Money): boolean {
  return compare(a, b) > 0;
}

/**
 * Checks if a >= b
 */
export function isGreaterThanOrEqual(a: Money, b: Money): boolean {
  return compare(a, b) >= 0;
}

/**
 * Checks if amount is zero
 */
export function isZero(money: Money): boolean {
  return money.amount_minor === 0;
}

/**
 * Checks if amount is positive (> 0)
 */
export function isPositive(money: Money): boolean {
  return money.amount_minor > 0;
}

/**
 * Checks if amount is negative (< 0)
 */
export function isNegative(money: Money): boolean {
  return money.amount_minor < 0;
}

/**
 * Returns the maximum of two Money values
 */
export function max(a: Money, b: Money): Money {
  return compare(a, b) >= 0 ? a : b;
}

/**
 * Returns the minimum of two Money values
 */
export function min(a: Money, b: Money): Money {
  return compare(a, b) <= 0 ? a : b;
}

// ============================================================================
// Conversion
// ============================================================================

/**
 * Converts Money to major units (decimal)
 */
export function toMajor(money: Money): number {
  const divisor = getMinorUnitMultiplier(money.currency_code);
  return money.amount_minor / divisor;
}

/**
 * Gets the amount in minor units
 */
export function toMinor(money: Money): number {
  return money.amount_minor;
}

/**
 * Rounds a decimal amount to minor units
 */
export function roundToMinor(amount: number, currency: CurrencyCode): number {
  const multiplier = getMinorUnitMultiplier(currency);
  return Math.round(amount * multiplier);
}

// ============================================================================
// Rounding Modes
// ============================================================================

export type RoundingMode = 'up' | 'down' | 'nearest' | 'toward_zero' | 'away_from_zero';

/**
 * Rounds an amount using the specified mode
 */
export function round(amount: number, currency: CurrencyCode, mode: RoundingMode): Money {
  const multiplier = getMinorUnitMultiplier(currency);
  const exactMinor = amount * multiplier;

  let rounded: number;
  switch (mode) {
    case 'up':
      rounded = Math.ceil(exactMinor);
      break;
    case 'down':
      rounded = Math.floor(exactMinor);
      break;
    case 'nearest':
      rounded = Math.round(exactMinor);
      break;
    case 'toward_zero':
      rounded = exactMinor >= 0 ? Math.floor(exactMinor) : Math.ceil(exactMinor);
      break;
    case 'away_from_zero':
      rounded = exactMinor >= 0 ? Math.ceil(exactMinor) : Math.floor(exactMinor);
      break;
  }

  return fromMinor(rounded, currency);
}

// ============================================================================
// Helpers
// ============================================================================

function assertSameCurrency(a: Money, b: Money): void {
  if (a.currency_code !== b.currency_code) {
    throw new MoneyError(
      `Currency mismatch: ${a.currency_code} and ${b.currency_code}`,
      'CURRENCY_MISMATCH'
    );
  }
}

/**
 * Custom error for Money operations
 */
export class MoneyError extends Error {
  constructor(
    message: string,
    public readonly code: MoneyErrorCode
  ) {
    super(message);
    this.name = 'MoneyError';
  }
}

export type MoneyErrorCode =
  | 'INVALID_AMOUNT'
  | 'INVALID_FACTOR'
  | 'INVALID_DIVISOR'
  | 'INVALID_PARTS'
  | 'INVALID_RATIOS'
  | 'DIVISION_BY_ZERO'
  | 'CURRENCY_MISMATCH'
  | 'AMOUNT_TOO_LARGE';
