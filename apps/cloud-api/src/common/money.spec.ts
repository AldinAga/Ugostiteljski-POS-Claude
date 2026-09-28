import { formatMinorExact } from './money';

describe('formatMinorExact', () => {
  it('formats a positive minor-unit amount with grouped thousands and para', () => {
    expect(formatMinorExact(1985000)).toBe('19.850,00 RSD');
  });

  it('formats a small amount with two decimal digits', () => {
    expect(formatMinorExact(150)).toBe('1,50 RSD');
  });

  it('formats zero', () => {
    expect(formatMinorExact(0)).toBe('0,00 RSD');
  });

  it('formats a negative amount with a leading minus and no double sign', () => {
    expect(formatMinorExact(-115000)).toBe('-1.150,00 RSD');
  });

  it('treats null/undefined as zero', () => {
    expect(formatMinorExact(null)).toBe('0,00 RSD');
    expect(formatMinorExact(undefined)).toBe('0,00 RSD');
  });

  it('rounds fractional minor units before formatting (money is integer minor units)', () => {
    expect(formatMinorExact(1985000.4)).toBe('19.850,00 RSD');
  });

  it('accepts a custom currency label', () => {
    expect(formatMinorExact(100, 'EUR')).toBe('1,00 EUR');
  });
});
