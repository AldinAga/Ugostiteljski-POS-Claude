import { CURRENCIES, type CurrencyCode, type Money, money, moneyFromMajor } from '@pos/contracts';

/**
 * Money value generators for test fixtures.
 *
 * All amounts are stored as minor units (integer). These helpers accept major
 * units (e.g. 10.50) and convert, avoiding the "divide by 100" noise in tests.
 */

/**
 * Default currency for generated money when none is specified.
 */
export const DEFAULT_CURRENCY: CurrencyCode = 'RSD';

/**
 * Creates a Money value from major units using the default currency.
 */
export function genMoney(majorAmount: number, currency: CurrencyCode = DEFAULT_CURRENCY): Money {
  return moneyFromMajor(majorAmount, currency);
}

/**
 * Creates a Money value directly from minor units.
 */
export function genMoneyMinor(
  minorAmount: number,
  currency: CurrencyCode = DEFAULT_CURRENCY
): Money {
  return money(minorAmount, currency);
}

/**
 * Zero money in the default currency.
 */
export const ZERO_MONEY: Money = money(0, DEFAULT_CURRENCY);

/**
 * Creates a random Money value within a range (major units).
 */
export function randomMoney(
  minMajor: number,
  maxMajor: number,
  currency: CurrencyCode = DEFAULT_CURRENCY
): Money {
  const major = minMajor + Math.random() * (maxMajor - minMajor);
  return moneyFromMajor(Number(major.toFixed(2)), currency);
}

/**
 * Pre-defined common amounts in RSD (minor units) for snapshot stability.
 */
export const COMMON_AMOUNTS_RSD = {
  FREE: money(0, 'RSD'),
  COFFEE: money(15000, 'RSD'), // 150.00 RSD
  MEAL: money(120000, 'RSD'), // 1,200.00 RSD
  BILL_SMALL: money(50000, 'RSD'), // 500.00 RSD
  BILL_MEDIUM: money(200000, 'RSD'), // 2,000.00 RSD
  BILL_LARGE: money(1000000, 'RSD'), // 10,000.00 RSD
} as const;

/**
 * All supported currencies for parameterised tests.
 */
export const ALL_CURRENCIES: CurrencyCode[] = Object.keys(CURRENCIES) as CurrencyCode[];

/**
 * Asserts two Money values are equal by value (amount + currency).
 */
export function moneyEqual(a: Money, b: Money): boolean {
  return a.amount_minor === b.amount_minor && a.currency_code === b.currency_code;
}
