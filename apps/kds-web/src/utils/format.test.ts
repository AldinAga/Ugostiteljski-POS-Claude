import { describe, expect, it } from 'vitest';
import { formatElapsedClock } from './format';

describe('formatElapsedClock', () => {
  it('formats seconds as MM:SS and grows past 99 minutes', () => {
    expect(formatElapsedClock(90)).toBe('01:30');
    expect(formatElapsedClock(6000 + 5)).toBe('100:05');
  });

  it('clamps a negative age to zero', () => {
    expect(formatElapsedClock(-4)).toBe('00:00');
  });

  it('shows a placeholder, never "NaN:NaN", when the age is not a number', () => {
    expect(formatElapsedClock(Number.NaN)).toBe('--:--');
    expect(formatElapsedClock(Number.POSITIVE_INFINITY)).toBe('--:--');
  });
});
