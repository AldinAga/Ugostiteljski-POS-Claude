import { describe, expect, it } from 'vitest';
import { formatMinorMoney, paymentMethodLabel, shareOfTotal } from '../money';

describe('formatMinorMoney', () => {
  it('formats integer minor units as „1.234,00 RSD“ (dot groups thousands, comma decimals)', () => {
    expect(formatMinorMoney(123400)).toBe('1.234,00 RSD');
    expect(formatMinorMoney(5)).toBe('0,05 RSD');
    expect(formatMinorMoney(0)).toBe('0,00 RSD');
    expect(formatMinorMoney(123456789)).toBe('1.234.567,89 RSD');
  });

  it('uses the location currency and keeps the sign for negatives', () => {
    expect(formatMinorMoney(1050, 'EUR')).toBe('10,50 EUR');
    expect(formatMinorMoney(-250)).toBe('-2,50 RSD');
  });

  it('treats missing values as zero rather than printing NaN', () => {
    expect(formatMinorMoney(undefined)).toBe('0,00 RSD');
    expect(formatMinorMoney(null)).toBe('0,00 RSD');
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

describe('shareOfTotal', () => {
  it('returns a 0..100 percentage and guards the zero-total case', () => {
    expect(shareOfTotal(25, 100)).toBe(25);
    expect(shareOfTotal(1, 3)).toBeCloseTo(33.33, 1);
    expect(shareOfTotal(10, 0)).toBe(0);
  });
});
