import { describe, it, expect } from 'vitest';
import {
  formatCurrency,
  parseCurrency,
  formatDate,
  formatTime,
  formatNumber,
  formatPercent,
  formatQuantity,
} from './formatters';

describe('formatCurrency', () => {
  it('formats using the default locale/currency (hr-HR / EUR)', () => {
    // Intl inserts a locale-specific space (may be a narrow no-break space,
    // not U+0020) between the amount and the symbol, so check content rather
    // than the exact whitespace byte.
    const result = formatCurrency(19.99);
    expect(result).toContain('19,99');
    expect(result).toContain('€');
  });

  it('respects an explicit currency and locale', () => {
    expect(formatCurrency(19.99, { locale: 'en-US', currency: 'USD' })).toBe('$19.99');
  });

  it('can omit the currency symbol and fall back to a plain decimal', () => {
    expect(formatCurrency(19.99, { showSymbol: false })).toBe('19,99');
  });
});

describe('parseCurrency', () => {
  it('parses a formatted currency string back into a number', () => {
    expect(parseCurrency('19,99 €')).toBeCloseTo(19.99, 2);
  });

  it('parses a plain decimal string', () => {
    expect(parseCurrency('19.99')).toBeCloseTo(19.99, 2);
  });

  it('returns 0 for unparseable input rather than NaN', () => {
    expect(parseCurrency('not a number')).toBe(0);
  });
});

describe('formatDate', () => {
  const d = new Date('2024-03-15T10:00:00.000Z');

  it('accepts a Date, an ISO string, or an epoch number', () => {
    const fromDate = formatDate(d);
    const fromIso = formatDate(d.toISOString());
    const fromEpoch = formatDate(d.getTime());
    expect(fromDate).toBe(fromIso);
    expect(fromDate).toBe(fromEpoch);
  });

  it('produces different output for different format levels', () => {
    const short = formatDate(d, { format: 'short' });
    const long = formatDate(d, { format: 'long' });
    expect(short).not.toBe(long);
  });
});

describe('formatTime', () => {
  it('formats hours and minutes by default (no seconds)', () => {
    const result = formatTime(new Date('2024-03-15T13:05:00.000Z').getTime(), false);
    expect(result.split(':').length).toBe(2);
  });

  it('includes seconds when requested', () => {
    const result = formatTime(new Date('2024-03-15T13:05:09.000Z').getTime(), true);
    expect(result.split(':').length).toBe(3);
  });
});

describe('formatNumber', () => {
  it('adds thousand separators using the default locale', () => {
    expect(formatNumber(1234567)).toBe('1.234.567');
  });

  it('supports decimal places', () => {
    expect(formatNumber(1234.5, { decimals: 2 })).toBe('1.234,50');
  });
});

describe('formatPercent', () => {
  it('appends a percent sign to the formatted number', () => {
    expect(formatPercent(42)).toBe('42%');
  });

  it('supports decimals', () => {
    expect(formatPercent(42.5, 1)).toBe('42,5%');
  });
});

describe('formatQuantity', () => {
  it('formats whole numbers with no decimals', () => {
    expect(formatQuantity(5)).toBe('5');
  });

  it('formats fractional quantities with 2 decimals', () => {
    expect(formatQuantity(2.5)).toBe('2,50');
  });

  it('appends a unit when given', () => {
    expect(formatQuantity(5, 'kg')).toBe('5 kg');
  });
});
