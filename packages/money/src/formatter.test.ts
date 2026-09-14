import { describe, it, expect } from 'vitest';
import { format, formatReceipt, formatAccounting, formatNumberPlain } from './formatter';
import { fromMinor } from './money';

describe('format', () => {
  it('formats EUR with symbol before the amount', () => {
    expect(format(fromMinor(1999, 'EUR'))).toBe('€ 19,99');
  });

  it('formats a currency whose symbol goes after the amount (RSD)', () => {
    expect(format(fromMinor(150000, 'RSD'))).toBe('1.500,00 din.');
  });

  it('adds thousands separators using the currency locale style', () => {
    expect(format(fromMinor(123456789, 'EUR'))).toBe('€ 1.234.567,89');
  });

  it('can omit the symbol', () => {
    expect(format(fromMinor(1999, 'EUR'), { symbol: false })).toBe('19,99');
  });

  it('can append the ISO currency code', () => {
    expect(format(fromMinor(1999, 'EUR'), { code: true })).toBe('€ 19,99 EUR');
  });

  it('can disable thousands separators', () => {
    expect(format(fromMinor(123456, 'EUR'), { thousandsSeparator: false })).toBe('€ 1234,56');
  });

  it('formats negative amounts with the minus sign next to the number, symbol first', () => {
    expect(format(fromMinor(-500, 'USD'))).toBe('$ -5.00');
  });

  it('uses accounting format (parentheses) for negatives when requested', () => {
    expect(format(fromMinor(-500, 'USD'), { accounting: true })).toBe('$ (5.00)');
  });

  it('does not parenthesize positive amounts even in accounting mode', () => {
    expect(format(fromMinor(500, 'USD'), { accounting: true })).toBe('$ 5.00');
  });
});

describe('formatReceipt / formatAccounting / formatNumberPlain', () => {
  it('formatReceipt includes the symbol but not the ISO code', () => {
    expect(formatReceipt(fromMinor(1999, 'EUR'))).toBe('€ 19,99');
  });

  it('formatAccounting parenthesizes negative amounts', () => {
    expect(formatAccounting(fromMinor(-1999, 'EUR'))).toBe('€ (19,99)');
  });

  it('formatNumberPlain omits both symbol and code', () => {
    expect(formatNumberPlain(fromMinor(1999, 'EUR'))).toBe('19,99');
  });
});
