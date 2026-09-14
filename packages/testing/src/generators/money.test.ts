import { describe, it, expect } from 'vitest';
import {
  genMoney,
  genMoneyMinor,
  ZERO_MONEY,
  randomMoney,
  COMMON_AMOUNTS_RSD,
  ALL_CURRENCIES,
  moneyEqual,
  DEFAULT_CURRENCY,
} from './money';

describe('genMoney / genMoneyMinor', () => {
  it('genMoney converts major units to minor units using the default currency', () => {
    const m = genMoney(19.99);
    expect(m.amount_minor).toBe(1999);
    expect(m.currency_code).toBe(DEFAULT_CURRENCY);
  });

  it('genMoney respects an explicit currency', () => {
    const m = genMoney(19.99, 'EUR');
    expect(m.currency_code).toBe('EUR');
  });

  it('genMoneyMinor takes minor units directly, no conversion', () => {
    const m = genMoneyMinor(1999);
    expect(m.amount_minor).toBe(1999);
  });
});

describe('ZERO_MONEY', () => {
  it('is zero in the default currency', () => {
    expect(ZERO_MONEY.amount_minor).toBe(0);
    expect(ZERO_MONEY.currency_code).toBe(DEFAULT_CURRENCY);
  });
});

describe('randomMoney', () => {
  it('produces an amount within the requested [min, max] major-unit range', () => {
    for (let i = 0; i < 50; i++) {
      const m = randomMoney(10, 20);
      const major = m.amount_minor / 100;
      expect(major).toBeGreaterThanOrEqual(10);
      expect(major).toBeLessThanOrEqual(20);
    }
  });

  it('returns an integer minor amount (never a float)', () => {
    const m = randomMoney(1, 2);
    expect(Number.isInteger(m.amount_minor)).toBe(true);
  });
});

describe('COMMON_AMOUNTS_RSD', () => {
  it('FREE is zero and the rest are strictly increasing', () => {
    expect(COMMON_AMOUNTS_RSD.FREE.amount_minor).toBe(0);
    expect(COMMON_AMOUNTS_RSD.COFFEE.amount_minor).toBeLessThan(
      COMMON_AMOUNTS_RSD.MEAL.amount_minor
    );
    expect(COMMON_AMOUNTS_RSD.BILL_SMALL.amount_minor).toBeLessThan(
      COMMON_AMOUNTS_RSD.BILL_MEDIUM.amount_minor
    );
    expect(COMMON_AMOUNTS_RSD.BILL_MEDIUM.amount_minor).toBeLessThan(
      COMMON_AMOUNTS_RSD.BILL_LARGE.amount_minor
    );
  });

  it('all amounts are RSD', () => {
    for (const value of Object.values(COMMON_AMOUNTS_RSD)) {
      expect(value.currency_code).toBe('RSD');
    }
  });
});

describe('ALL_CURRENCIES', () => {
  it('is non-empty and includes the default currency', () => {
    expect(ALL_CURRENCIES.length).toBeGreaterThan(0);
    expect(ALL_CURRENCIES).toContain(DEFAULT_CURRENCY);
  });
});

describe('moneyEqual', () => {
  it('is true for same amount and currency', () => {
    expect(moneyEqual(genMoneyMinor(100, 'EUR'), genMoneyMinor(100, 'EUR'))).toBe(true);
  });

  it('is false for different amount or currency', () => {
    expect(moneyEqual(genMoneyMinor(100, 'EUR'), genMoneyMinor(200, 'EUR'))).toBe(false);
    expect(moneyEqual(genMoneyMinor(100, 'EUR'), genMoneyMinor(100, 'USD'))).toBe(false);
  });
});
