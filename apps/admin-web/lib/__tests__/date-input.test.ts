import { describe, expect, it } from 'vitest';
import { formatSerbianDate, parseSerbianDate } from '../date-input';

describe('parseSerbianDate', () => {
  it('parses dd.mm.yyyy. with the trailing dot', () => {
    expect(parseSerbianDate('13.11.2026.')).toBe('2026-11-13');
  });

  it('parses without the trailing dot and with surrounding spaces', () => {
    expect(parseSerbianDate(' 13.11.2026 ')).toBe('2026-11-13');
  });

  it('accepts single-digit day and month', () => {
    expect(parseSerbianDate('5.3.2026.')).toBe('2026-03-05');
  });

  it('accepts a leap day only in leap years', () => {
    expect(parseSerbianDate('29.02.2028.')).toBe('2028-02-29');
    expect(parseSerbianDate('29.02.2026.')).toBeNull();
    expect(parseSerbianDate('29.02.2100.')).toBeNull();
  });

  it('rejects impossible calendar dates', () => {
    expect(parseSerbianDate('31.02.2026.')).toBeNull();
    expect(parseSerbianDate('31.04.2026.')).toBeNull();
    expect(parseSerbianDate('00.01.2026.')).toBeNull();
    expect(parseSerbianDate('10.13.2026.')).toBeNull();
  });

  it('rejects malformed input', () => {
    for (const bad of [
      '',
      '13.11.',
      '13/11/2026',
      '2026-11-13',
      '13.11.26.',
      'abc',
      '13.11.2026..',
    ]) {
      expect(parseSerbianDate(bad), bad).toBeNull();
    }
  });
});

describe('formatSerbianDate', () => {
  it('formats ISO dates and round-trips', () => {
    expect(formatSerbianDate('2026-11-13')).toBe('13.11.2026.');
    expect(parseSerbianDate(formatSerbianDate('2028-02-29'))).toBe('2028-02-29');
  });

  it('returns an empty string for non-ISO input', () => {
    expect(formatSerbianDate('')).toBe('');
    expect(formatSerbianDate(undefined)).toBe('');
    expect(formatSerbianDate('13.11.2026.')).toBe('');
  });
});
