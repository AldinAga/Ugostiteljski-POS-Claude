import { describe, it, expect } from 'vitest';
import {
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
  isGreaterThan,
  isZero,
  isPositive,
  isNegative,
  max,
  min,
  toMajor,
  toMinor,
  round,
  MoneyError,
} from './money';

// This is financial arithmetic for a POS system. CLAUDE.md is explicit:
// "Money is integer minor units. Never floats." These tests lock down the
// invariants that make that rule safe to rely on elsewhere in the codebase.

describe('fromMinor / fromMajor', () => {
  it('creates money from integer minor units', () => {
    const m = fromMinor(1999, 'EUR');
    expect(m.amount_minor).toBe(1999);
    expect(m.currency_code).toBe('EUR');
  });

  it('rejects non-integer minor amounts', () => {
    expect(() => fromMinor(19.99, 'EUR')).toThrow(MoneyError);
  });

  it('rejects non-finite amounts', () => {
    expect(() => fromMinor(Infinity, 'EUR')).toThrow(MoneyError);
    expect(() => fromMinor(NaN, 'EUR')).toThrow(MoneyError);
  });

  it('rejects amounts outside the safe integer range', () => {
    expect(() => fromMinor(Number.MAX_SAFE_INTEGER + 10, 'EUR')).toThrow(MoneyError);
  });

  it('converts major units to minor units by rounding', () => {
    expect(fromMajor(19.99, 'EUR').amount_minor).toBe(1999);
    // 10.005 EUR -> floating point noise means * 100 is 1000.4999...; Math.round handles it.
    expect(fromMajor(10.005, 'EUR').amount_minor).toBe(1001);
  });

  it('zero() produces a zero-amount Money in the given currency', () => {
    const z = zero('USD');
    expect(z.amount_minor).toBe(0);
    expect(z.currency_code).toBe('USD');
  });
});

describe('arithmetic', () => {
  it('adds same-currency amounts', () => {
    const result = add(fromMinor(1000, 'EUR'), fromMinor(250, 'EUR'));
    expect(result.amount_minor).toBe(1250);
  });

  it('throws on currency mismatch for add', () => {
    expect(() => add(fromMinor(100, 'EUR'), fromMinor(100, 'USD'))).toThrow(MoneyError);
  });

  it('subtracts same-currency amounts, allowing negative results', () => {
    const result = subtract(fromMinor(500, 'EUR'), fromMinor(700, 'EUR'));
    expect(result.amount_minor).toBe(-200);
  });

  it('multiplies and rounds to the nearest minor unit', () => {
    // 333 * 1.5 = 499.5 -> rounds to 500 (round-half-up via Math.round)
    expect(multiply(fromMinor(333, 'EUR'), 1.5).amount_minor).toBe(500);
  });

  it('divides and rounds to the nearest minor unit', () => {
    expect(divide(fromMinor(1000, 'EUR'), 3).amount_minor).toBe(333);
  });

  it('throws MoneyError (not a raw error) on division by zero', () => {
    expect(() => divide(fromMinor(1000, 'EUR'), 0)).toThrow(MoneyError);
  });
});

describe('distribute', () => {
  it('splits an amount into N parts whose sum equals the original', () => {
    const parts = distribute(fromMinor(1000, 'EUR'), 3);
    expect(parts).toHaveLength(3);
    const total = parts.reduce((sum, p) => sum + p.amount_minor, 0);
    expect(total).toBe(1000);
    // 1000 / 3 = 333 remainder 1 -> first part gets the extra cent.
    expect(parts.map((p) => p.amount_minor)).toEqual([334, 333, 333]);
  });

  it('rejects zero or negative part counts', () => {
    expect(() => distribute(fromMinor(1000, 'EUR'), 0)).toThrow(MoneyError);
    expect(() => distribute(fromMinor(1000, 'EUR'), -1)).toThrow(MoneyError);
  });
});

describe('allocate', () => {
  it('splits an amount by ratio, sum equals the original (bill splitting)', () => {
    // A classic case that breaks naive division: 100 split 1/3, 1/3, 1/3.
    const parts = allocate(fromMinor(100, 'EUR'), [1, 1, 1]);
    expect(parts).toHaveLength(3);
    const total = parts.reduce((sum, p) => sum + p.amount_minor, 0);
    expect(total).toBe(100);
  });

  it('supports uneven ratios (e.g. 70/30 split)', () => {
    const parts = allocate(fromMinor(1000, 'EUR'), [70, 30]);
    const total = parts.reduce((sum, p) => sum + p.amount_minor, 0);
    expect(total).toBe(1000);
    expect(parts[0].amount_minor).toBe(700);
    expect(parts[1].amount_minor).toBe(300);
  });

  it('rejects empty ratio lists', () => {
    expect(() => allocate(fromMinor(1000, 'EUR'), [])).toThrow(MoneyError);
  });

  it('rejects non-positive total ratio', () => {
    expect(() => allocate(fromMinor(1000, 'EUR'), [0, 0])).toThrow(MoneyError);
  });
});

describe('abs / negate', () => {
  it('abs() returns a positive amount', () => {
    expect(abs(fromMinor(-500, 'EUR')).amount_minor).toBe(500);
    expect(abs(fromMinor(500, 'EUR')).amount_minor).toBe(500);
  });

  it('negate() flips the sign', () => {
    expect(negate(fromMinor(500, 'EUR')).amount_minor).toBe(-500);
    expect(negate(fromMinor(-500, 'EUR')).amount_minor).toBe(500);
  });
});

describe('comparisons', () => {
  it('equals() checks amount and currency', () => {
    expect(equals(fromMinor(100, 'EUR'), fromMinor(100, 'EUR'))).toBe(true);
    expect(equals(fromMinor(100, 'EUR'), fromMinor(100, 'USD'))).toBe(false);
    expect(equals(fromMinor(100, 'EUR'), fromMinor(200, 'EUR'))).toBe(false);
  });

  it('compare() and the derived predicates order money correctly', () => {
    const a = fromMinor(100, 'EUR');
    const b = fromMinor(200, 'EUR');
    expect(compare(a, b)).toBeLessThan(0);
    expect(compare(b, a)).toBeGreaterThan(0);
    expect(compare(a, a)).toBe(0);
    expect(isLessThan(a, b)).toBe(true);
    expect(isGreaterThan(b, a)).toBe(true);
  });

  it('isZero / isPositive / isNegative', () => {
    expect(isZero(fromMinor(0, 'EUR'))).toBe(true);
    expect(isPositive(fromMinor(1, 'EUR'))).toBe(true);
    expect(isNegative(fromMinor(-1, 'EUR'))).toBe(true);
    expect(isPositive(fromMinor(-1, 'EUR'))).toBe(false);
  });

  it('max / min pick the correct Money by amount', () => {
    const a = fromMinor(100, 'EUR');
    const b = fromMinor(200, 'EUR');
    expect(max(a, b)).toBe(b);
    expect(min(a, b)).toBe(a);
  });
});

describe('conversion', () => {
  it('toMajor divides by the currency multiplier', () => {
    expect(toMajor(fromMinor(1999, 'EUR'))).toBeCloseTo(19.99, 5);
  });

  it('toMinor returns the raw integer amount', () => {
    expect(toMinor(fromMinor(1999, 'EUR'))).toBe(1999);
  });
});

describe('round', () => {
  it('rounds "up" using ceiling', () => {
    expect(round(19.991, 'EUR', 'up').amount_minor).toBe(2000);
  });

  it('rounds "down" using floor', () => {
    expect(round(19.999, 'EUR', 'down').amount_minor).toBe(1999);
  });

  it('rounds "toward_zero" for negative amounts', () => {
    expect(round(-19.999, 'EUR', 'toward_zero').amount_minor).toBe(-1999);
  });

  it('rounds "away_from_zero" for negative amounts', () => {
    expect(round(-19.001, 'EUR', 'away_from_zero').amount_minor).toBe(-1901);
  });
});
