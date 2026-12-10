import { describe, expect, it } from 'vitest';
import {
  currencyLabel,
  formatIsoDate,
  formatMinorAmount,
  formatMinorMoney,
  formatQuantity,
  paymentMethodLabel,
  shareOfTotal,
  unitTypeLabel,
} from '../money';

describe('formatQuantity / formatMinorAmount / formatIsoDate', () => {
  it('drops trailing zeros and uses a decimal comma', () => {
    expect(formatQuantity('5.000000')).toBe('5');
    expect(formatQuantity('2.500000')).toBe('2,5');
    expect(formatQuantity(1234.25)).toBe('1.234,25');
    expect(formatQuantity(null)).toBe('—');
    expect(formatQuantity('abc')).toBe('abc');
  });

  it('formats money without currency in Serbian style', () => {
    expect(formatMinorAmount(261120)).toBe('2.611,20');
  });

  it('formats ISO dates as dd.mm.yyyy.', () => {
    expect(formatIsoDate('2026-10-12')).toBe('12.10.2026.');
    expect(formatIsoDate('2026-11-13T09:00:00Z')).toBe('13.11.2026.');
  });
});

describe('formatMinorMoney', () => {
  it('formats integer minor units as „1.234,00 din.“ (dot groups thousands, comma decimals)', () => {
    expect(formatMinorMoney(123400)).toBe('1.234,00 din.');
    expect(formatMinorMoney(5)).toBe('0,05 din.');
    expect(formatMinorMoney(0)).toBe('0,00 din.');
    expect(formatMinorMoney(123456789)).toBe('1.234.567,89 din.');
  });

  it('uses the location currency and keeps the sign for negatives', () => {
    expect(formatMinorMoney(1050, 'EUR')).toBe('10,50 EUR');
    expect(formatMinorMoney(-250)).toBe('-2,50 din.');
  });

  it('treats missing values as zero rather than printing NaN', () => {
    expect(formatMinorMoney(undefined)).toBe('0,00 din.');
    expect(formatMinorMoney(null)).toBe('0,00 din.');
  });

  it('prints the dinar as "din." for the ISO code RSD, and nothing else is renamed', () => {
    expect(formatMinorMoney(123400, 'RSD')).toBe('1.234,00 din.');
    expect(formatMinorMoney(123400, 'BAM')).toBe('1.234,00 BAM');
  });
});

describe('currencyLabel', () => {
  it('maps RSD to din. and leaves every other code unchanged', () => {
    expect(currencyLabel('RSD')).toBe('din.');
    expect(currencyLabel('EUR')).toBe('EUR');
    expect(currencyLabel('din.')).toBe('din.');
  });
});

describe('paymentMethodLabel', () => {
  it('maps the known method types to Serbian names', () => {
    expect(paymentMethodLabel('cash')).toBe('Gotovina');
    expect(paymentMethodLabel('card')).toBe('Kartica');
  });

  it('shows any other method type as its raw key instead of hiding it', () => {
    expect(paymentMethodLabel('voucher')).toBe('voucher');
  });
});

describe('unitTypeLabel', () => {
  it('maps every unit type to Serbian and shows unknown keys raw', () => {
    expect(['weight', 'volume', 'count', 'length', 'other'].map(unitTypeLabel)).toEqual([
      'Težina',
      'Zapremina',
      'Komadi',
      'Dužina',
      'Ostalo',
    ]);
    expect(unitTypeLabel('area')).toBe('area');
  });

  it('formats a conversion factor without trailing zeros', () => {
    expect(formatQuantity('0.001000')).toBe('0,001');
    expect(formatQuantity('1000.000000')).toBe('1.000');
  });
});

describe('shareOfTotal', () => {
  it('returns a 0..100 percentage and guards the zero-total case', () => {
    expect(shareOfTotal(25, 100)).toBe(25);
    expect(shareOfTotal(1, 3)).toBeCloseTo(33.33, 1);
    expect(shareOfTotal(10, 0)).toBe(0);
  });
});
