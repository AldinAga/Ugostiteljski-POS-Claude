import 'vitest';

interface Money {
  amount_minor: number;
  currency_code: string;
}

declare module 'vitest' {
  interface Assertion<T = any> {
    /** Asserts `received` equals `expected` by value (Money value object comparison). */
    toEqualMoney(expected: Money): T;

    /** Asserts `received` has the given minor-unit amount, ignoring currency. */
    toHaveMinorAmount(amountMinor: number): T;

    /** Asserts `received` has the given currency code, ignoring amount. */
    toHaveCurrency(currencyCode: string): T;

    /** Asserts `received` is within `maxMs` ms of `expected` (accepts ISO string, Date, epoch ms). */
    toBeWithinMsOf(expected: string | Date | number, maxMs: number): T;

    /** Asserts `received` is within the last `maxDays` days (future or past). */
    toBeRecent(maxDays?: number): T;

    /** Asserts `received` is within the last `maxDays` days and in the past. */
    toBeRecentPast(maxDays?: number): T;

    /** Asserts `received` and `expected` fall on the same UTC calendar day. */
    toBeSameDay(expected: string | Date | number): T;

    /** Asserts `received` is a valid UUID (v4 or v7). */
    toBeUuid(): T;

    /** Asserts `received` is a valid UUIDv7. */
    toBeUuidV7(): T;
  }

  interface AsymmetricMatchersContaining {
    toEqualMoney(expected: Money): any;
    toHaveMinorAmount(amountMinor: number): any;
    toHaveCurrency(currencyCode: string): any;
    toBeWithinMsOf(expected: string | Date | number, maxMs: number): any;
    toBeRecent(maxDays?: number): any;
    toBeRecentPast(maxDays?: number): any;
    toBeSameDay(expected: string | Date | number): any;
    toBeUuid(): any;
    toBeUuidV7(): any;
  }
}
