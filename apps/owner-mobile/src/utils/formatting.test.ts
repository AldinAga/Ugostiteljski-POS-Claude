import { describe, expect, it } from 'vitest';
import {
  accountWord,
  formatCurrency,
  formatDate,
  formatIsoDay,
  formatMinor,
  formatMinorExact,
  formatNumber,
  formatQuantity,
  formatTime,
} from './index';

describe('formatIsoDay', () => {
  it('turns a business date into Serbian day format without timezone shift', () => {
    expect(formatIsoDay('2026-11-17')).toBe('17.11.2026.');
    expect(formatIsoDay('2026-01-01T23:59:59Z')).toBe('01.01.2026.');
  });

  it('leaves non-ISO input untouched', () => {
    expect(formatIsoDay('')).toBe('');
    expect(formatIsoDay('danas')).toBe('danas');
  });
});

describe('money formatting (Serbian conventions, no Intl)', () => {
  it('formats minor units with para and thousands separators', () => {
    expect(formatMinorExact(1985000)).toBe('19.850,00 RSD');
    expect(formatMinorExact(-115000)).toBe('-1.150,00 RSD');
    expect(formatMinorExact(5)).toBe('0,05 RSD');
    expect(formatMinorExact(123456789)).toBe('1.234.567,89 RSD');
    expect(formatMinorExact(null)).toBe('0,00 RSD');
  });

  it('uses one format for major and minor units: 1.000,00 RSD', () => {
    expect(formatCurrency(0)).toBe('0,00 RSD');
    expect(formatCurrency(1000)).toBe('1.000,00 RSD');
    expect(formatCurrency(19850.5)).toBe('19.850,50 RSD');
    expect(formatMinor(100000)).toBe('1.000,00 RSD');
    expect(formatMinor(1985000)).toBe('19.850,00 RSD');
    expect(formatMinor(-115000)).toBe('-1.150,00 RSD');
    expect(formatMinor(null)).toBe('0,00 RSD');
  });

  it('formats plain numbers and trims quantity zeros', () => {
    expect(formatNumber(1234.5, 2)).toBe('1.234,50');
    expect(formatNumber(-0.001, 2)).toBe('0,00');
    expect(formatQuantity(0.5)).toBe('0,5');
    expect(formatQuantity(1200)).toBe('1.200');
  });
});

describe('accountWord (Serbian plural for "račun")', () => {
  it('uses the nominative singular for 1, 21, 31...', () => {
    expect(accountWord(1)).toBe('račun');
    expect(accountWord(21)).toBe('račun');
    expect(accountWord(31)).toBe('račun');
  });

  it('uses the genitive form for 2-4, 5+, 0, and the 11-14 exception', () => {
    expect(accountWord(2)).toBe('računa');
    expect(accountWord(5)).toBe('računa');
    expect(accountWord(0)).toBe('računa');
    expect(accountWord(11)).toBe('računa');
    expect(accountWord(21 + 90)).toBe('računa'); // 111 -> exception band
  });
});

describe('date formatting (Latin script)', () => {
  const d = new Date('2026-09-28T18:48:05.000+02:00');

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
