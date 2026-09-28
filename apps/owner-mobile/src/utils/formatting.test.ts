import { describe, expect, it } from 'vitest';
import {
  formatCurrency,
  formatDate,
  formatMinor,
  formatMinorExact,
  formatNumber,
  formatQuantity,
  formatTime,
} from './index';

describe('money formatting (Serbian conventions, no Intl)', () => {
  it('formats minor units with para and thousands separators', () => {
    expect(formatMinorExact(1985000)).toBe('19.850,00 RSD');
    expect(formatMinorExact(-115000)).toBe('-1.150,00 RSD');
    expect(formatMinorExact(5)).toBe('0,05 RSD');
    expect(formatMinorExact(123456789)).toBe('1.234.567,89 RSD');
    expect(formatMinorExact(null)).toBe('0,00 RSD');
  });

  it('formats whole dinars', () => {
    expect(formatCurrency(0)).toBe('0 RSD');
    expect(formatCurrency(19850)).toBe('19.850 RSD');
    expect(formatMinor(1985000)).toBe('19.850 RSD');
    expect(formatMinor(-115000)).toBe('-1.150 RSD');
  });

  it('formats plain numbers and trims quantity zeros', () => {
    expect(formatNumber(1234.5, 2)).toBe('1.234,50');
    expect(formatNumber(-0.001, 2)).toBe('0,00');
    expect(formatQuantity(0.5)).toBe('0,5');
    expect(formatQuantity(1200)).toBe('1.200');
  });
});

describe('date formatting (Latin script)', () => {
  const d = new Date(2026, 8, 28, 18, 48, 5);

  it('uses Latin month names, never Cyrillic', () => {
    const long = formatDate(d, 'long');
    expect(long).toBe('28. sep 2026. u 18:48');
    expect(long).not.toMatch(/[Ѐ-ӿ]/);
  });

  it('formats short dates and times', () => {
    expect(formatDate(d)).toBe('28.09.2026.');
    expect(formatTime(d)).toBe('18:48');
    expect(formatDate('not a date', 'long')).toBe('–');
  });
});
