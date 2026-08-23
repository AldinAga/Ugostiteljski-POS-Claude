import { type Money } from '@pos/contracts';

/**
 * Money comparison matchers.
 *
 * The contracts package models money as a `{ amount_minor, currency_code }`
 * value object, so naive `toBe` equality between independently-constructed
 * objects fails even when the values match. These matchers compare by value.
 */

function isMoney(value: unknown): value is Money {
  if (typeof value !== 'object' || value === null) return false;
  const v = value as Record<string, unknown>;
  return typeof v.amount_minor === 'number' && typeof v.currency_code === 'string';
}

function describeMoney(value: unknown): string {
  if (isMoney(value)) {
    return `${value.amount_minor} ${value.currency_code}`;
  }
  return JSON.stringify(value);
}

/**
 * Asserts that `received` is a Money value equal (by value) to `expected`.
 */
export const toEqualMoney = (received: unknown, expected: Money) => {
  const pass =
    isMoney(received) &&
    received.amount_minor === expected.amount_minor &&
    received.currency_code === expected.currency_code;

  return {
    pass,
    message: () =>
      pass
        ? `expected ${describeMoney(received)} not to equal ${describeMoney(expected)}`
        : `expected ${describeMoney(received)} to equal ${describeMoney(expected)}`,
  };
};

/**
 * Asserts that `received` is a Money value with the expected amount (in minor
 * units), ignoring the currency.
 */
export const toHaveMinorAmount = (received: unknown, amountMinor: number) => {
  const pass = isMoney(received) && received.amount_minor === amountMinor;

  return {
    pass,
    message: () =>
      pass
        ? `expected ${describeMoney(received)} not to have minor amount ${amountMinor}`
        : `expected ${describeMoney(received)} to have minor amount ${amountMinor}`,
  };
};

/**
 * Asserts that `received` is a Money value with the expected currency, ignoring
 * the amount.
 */
export const toHaveCurrency = (received: unknown, currencyCode: string) => {
  const pass = isMoney(received) && received.currency_code === currencyCode;

  return {
    pass,
    message: () =>
      pass
        ? `expected ${describeMoney(received)} not to have currency ${currencyCode}`
        : `expected ${describeMoney(received)} to have currency ${currencyCode}`,
  };
};

export const moneyMatchers = {
  toEqualMoney,
  toHaveMinorAmount,
  toHaveCurrency,
};
