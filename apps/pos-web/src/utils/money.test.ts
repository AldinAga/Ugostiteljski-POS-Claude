import { describe, expect, it } from 'vitest';
import { formatMinor, formatModifierDelta } from './money';

describe('formatModifierDelta', () => {
  it('prefixes a positive delta with a plus sign', () => {
    expect(formatModifierDelta(5000, 'RSD')).toBe(`+${formatMinor(5000, 'RSD')}`);
  });

  it('keeps the minus sign Intl already produces for a negative delta', () => {
    const formatted = formatModifierDelta(-5000, 'RSD');
    expect(formatted).toBe(formatMinor(-5000, 'RSD'));
    expect(formatted).toContain('-');
    expect(formatted.startsWith('+')).toBe(false);
  });

  it('does not add a sign for a zero delta', () => {
    expect(formatModifierDelta(0, 'RSD')).toBe(formatMinor(0, 'RSD'));
  });
});
