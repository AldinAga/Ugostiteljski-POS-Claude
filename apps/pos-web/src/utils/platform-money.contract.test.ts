import { describe, expect, it } from 'vitest';
import {
  allocate,
  distribute,
  divide,
  fromMajor,
  fromMinor,
  mulDivRound,
  multiply,
} from '@platform/money';

/**
 * Pins the rounding behaviour of the vendored @platform/money (0.3.0) that a refund or storno
 * relies on. This app only formats amounts today (utils/money.ts uses fromMinor and format), so
 * this is a contract test: if the vendored tarball is ever swapped back to a build that rounds a
 * negative half toward zero (0.2.x, Math.round), a reversal differs from its original by one
 * minor unit and these fail. Expected values were measured against both builds.
 */

const rsd = (minor: number) => fromMinor(minor, 'RSD');
const minors = (parts: readonly { amount_minor: number }[]) => parts.map((p) => p.amount_minor);

describe('@platform/money rounding for reversals', () => {
  it('a storno of an exact half equals the original with the sign flipped', () => {
    // 5 x 0.1 = 0.5 and -5 x 0.1 = -0.5: both halves go away from zero (0.2.x gave 1 and -0).
    expect(multiply(rsd(5), 0.1).amount_minor).toBe(1);
    expect(multiply(rsd(-5), 0.1).amount_minor).toBe(-1);
  });

  it('rounds a negative factor or divisor away from zero too', () => {
    expect(multiply(rsd(5), -0.5).amount_minor).toBe(-3);
    expect(divide(rsd(5), -2).amount_minor).toBe(-3);
    expect(divide(rsd(-5), 2).amount_minor).toBe(-3);
  });

  it('never returns negative zero', () => {
    expect(Object.is(fromMajor(-0.004, 'RSD').amount_minor, 0)).toBe(true);
    expect(Object.is(fromMinor(-0, 'RSD').amount_minor, 0)).toBe(true);
    expect(fromMajor(-0.005, 'RSD').amount_minor).toBe(-1);
  });

  it('distribute of a negative amount sums to the input', () => {
    // 0.2.x gave [-2, -2, -2], one minor unit too much.
    const parts = minors(distribute(rsd(-5), 3));
    expect(parts).toEqual([-2, -2, -1]);
    expect(parts.reduce((a, b) => a + b, 0)).toBe(-5);
    expect(minors(distribute(rsd(5), 3)).reduce((a, b) => a + b, 0)).toBe(5);
  });

  it('allocate of a negative amount sums to the input', () => {
    const parts = minors(allocate(rsd(-5), [1, 1]));
    expect(parts.reduce((a, b) => a + b, 0)).toBe(-5);
  });

  it('mulDivRound takes the VAT inside a gross amount in integer arithmetic', () => {
    // 20 % VAT inside 12000 gross is exactly 2000; a negative half goes away from zero.
    expect(mulDivRound(rsd(12000), 20, 120).amount_minor).toBe(2000);
    expect(mulDivRound(rsd(-5), 1, 2).amount_minor).toBe(-3);
    expect(mulDivRound(rsd(5), 1, 2).amount_minor).toBe(3);
  });
});
