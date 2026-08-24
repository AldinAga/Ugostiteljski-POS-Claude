import { describe, expect, it } from 'vitest';
import {
  CURRENCIES,
  abs,
  add,
  divide,
  equals,
  isNegative,
  isPositive,
  isZero,
  max,
  min,
  money,
  moneyFromMajor,
  multiply,
  negate,
  subtract,
  toMajor,
  zero,
} from './money';
import type { CurrencyCode } from './money';

/**
 * Contract tests for the Money value object.
 *
 * Money crosses every seam in the system: pos-web builds a cart, site-gateway
 * persists it, cloud-api reconciles it and the fiscalization service prints it
 * on a legally binding receipt. Two properties have to hold everywhere or the
 * numbers stop agreeing:
 *
 *   1. The wire shape is `{ amount_minor, currency_code }`, with the amount an
 *      INTEGER in minor units. Renaming either field, or letting a float in,
 *      breaks every consumer at once.
 *   2. `CURRENCIES` must cover exactly the `CurrencyCode` union. Every
 *      major/minor conversion indexes into it, so a code that is in the union
 *      but missing from the registry crashes with an unhelpful
 *      "cannot read minorUnitDigits of undefined" at conversion time - and RSD
 *      is not optional here, it is the currency the Serbian fiscal device
 *      requires.
 */

describe('the currency registry', () => {
  it('supports exactly the documented currency set', () => {
    // Hard-coded on purpose. Dropping or renaming a currency is a breaking
    // change for stored data and for the fiscal printer, and must not be
    // possible to do quietly.
    expect(Object.keys(CURRENCIES).sort()).toEqual([
      'BAM',
      'CHF',
      'EUR',
      'GBP',
      'HRK',
      'RSD',
      'USD',
    ]);
  });

  it('gives every currency a self-consistent, usable entry', () => {
    for (const [key, info] of Object.entries(CURRENCIES)) {
      // The key and the `code` field must agree - lookups happen by both.
      expect(info.code).toBe(key);
      expect(Number.isInteger(info.minorUnitDigits)).toBe(true);
      expect(info.minorUnitDigits).toBeGreaterThanOrEqual(0);
      expect(info.symbol.length).toBeGreaterThan(0);
      expect(info.name.length).toBeGreaterThan(0);
    }
  });

  it('converts major to minor and back for every registered currency', () => {
    // Catches a currency added to the union but not the registry: the
    // conversion below would throw on the missing entry.
    for (const code of Object.keys(CURRENCIES) as CurrencyCode[]) {
      const m = moneyFromMajor(12.34, code);
      expect(Number.isInteger(m.amount_minor)).toBe(true);
      expect(toMajor(m)).toBeCloseTo(12.34, 10);
      expect(m.currency_code).toBe(code);
    }
  });

  it('treats RSD as having 2 minor digits (para)', () => {
    // ISO 4217 says RSD has 2 decimal digits and the code deliberately follows
    // that. Flipping this to 0 would multiply every stored Serbian price by 100.
    expect(CURRENCIES.RSD.minorUnitDigits).toBe(2);
    expect(moneyFromMajor(19.99, 'RSD').amount_minor).toBe(1999);
  });
});

describe('money()', () => {
  it('produces the exact wire shape consumers deserialise', () => {
    const m = money(1999, 'RSD');
    // Field names are the contract. `amount` or `currency` instead would
    // deserialise as undefined on the other side of the wire.
    expect(Object.keys(m).sort()).toEqual(['amount_minor', 'currency_code']);
    expect(m).toEqual({ amount_minor: 1999, currency_code: 'RSD' });
    expect(JSON.parse(JSON.stringify(m))).toEqual(m);
  });

  it('rejects a non-integer amount instead of silently storing a float', () => {
    // This is the guard that keeps 0.1 + 0.2 out of the ledger. A caller that
    // passes major units by mistake (19.99 instead of 1999) must be told.
    expect(() => money(19.99, 'RSD')).toThrow(/integer/i);
    expect(() => money(NaN, 'EUR')).toThrow(/integer/i);
    expect(() => money(Infinity, 'EUR')).toThrow(/integer/i);
  });

  it('allows zero and negative amounts, which refunds and adjustments need', () => {
    expect(money(0, 'EUR').amount_minor).toBe(0);
    expect(money(-500, 'EUR').amount_minor).toBe(-500);
  });

  it('returns a frozen object so a shared Money cannot be mutated in place', () => {
    const m = money(100, 'EUR');
    expect(Object.isFrozen(m)).toBe(true);
  });
});

describe('arithmetic', () => {
  it('refuses to mix currencies rather than producing a wrong total', () => {
    const rsd = money(1000, 'RSD');
    const eur = money(1000, 'EUR');
    // Without these guards a mixed cart silently totals 2000 of nothing.
    expect(() => add(rsd, eur)).toThrow(/different currencies/i);
    expect(() => subtract(rsd, eur)).toThrow(/different currencies/i);
    expect(() => max(rsd, eur)).toThrow(/different currencies/i);
    expect(() => min(rsd, eur)).toThrow(/different currencies/i);
  });

  it('adds and subtracts in minor units without float drift', () => {
    // The classic 0.1 + 0.2 case, in cents. Doing this in major units yields
    // 0.30000000000000004 and a receipt that fails to reconcile.
    const sum = add(moneyFromMajor(0.1, 'EUR'), moneyFromMajor(0.2, 'EUR'));
    expect(sum.amount_minor).toBe(30);
    expect(toMajor(sum)).toBe(0.3);

    expect(subtract(money(1000, 'EUR'), money(1, 'EUR')).amount_minor).toBe(999);
  });

  it('keeps multiply and divide on integers by rounding', () => {
    // A 10% discount on 19.99 is 17.991 minor units short of an integer.
    // Multiply must round, not hand a float to `money()` and throw.
    const discounted = multiply(money(1999, 'RSD'), 0.9);
    expect(discounted.amount_minor).toBe(1799);
    expect(Number.isInteger(discounted.amount_minor)).toBe(true);

    // Splitting a bill three ways.
    const share = divide(money(1000, 'EUR'), 3);
    expect(share.amount_minor).toBe(333);
  });

  it('throws on divide by zero instead of returning Infinity money', () => {
    // Math.round(Infinity) is Infinity, which `money()` rejects as non-integer.
    // Worth pinning: an "empty split" bug must surface as an error, not as an
    // Infinity that later serialises to JSON `null`.
    expect(() => divide(money(1000, 'EUR'), 0)).toThrow(/integer/i);
  });

  it('preserves the currency through every operation', () => {
    const m = money(1000, 'BAM');
    for (const result of [multiply(m, 2), divide(m, 2), abs(negate(m)), negate(m)]) {
      expect(result.currency_code).toBe('BAM');
    }
  });
});

describe('comparison and predicates', () => {
  it('treats equality as amount AND currency', () => {
    // Comparing only the amount would make 1000 RSD equal to 1000 EUR.
    expect(equals(money(1000, 'RSD'), money(1000, 'RSD'))).toBe(true);
    expect(equals(money(1000, 'RSD'), money(1000, 'EUR'))).toBe(false);
    expect(equals(money(1000, 'RSD'), money(1001, 'RSD'))).toBe(false);
  });

  it('classifies zero, positive and negative without overlap', () => {
    const z = zero('EUR');
    expect([isZero(z), isPositive(z), isNegative(z)]).toEqual([true, false, false]);

    const pos = money(1, 'EUR');
    expect([isZero(pos), isPositive(pos), isNegative(pos)]).toEqual([false, true, false]);

    const neg = money(-1, 'EUR');
    expect([isZero(neg), isPositive(neg), isNegative(neg)]).toEqual([false, false, true]);
  });

  it('picks the arithmetic max/min, not the absolute one', () => {
    const refund = money(-500, 'EUR');
    const charge = money(100, 'EUR');
    expect(max(refund, charge)).toEqual(charge);
    expect(min(refund, charge)).toEqual(refund);
  });
});
