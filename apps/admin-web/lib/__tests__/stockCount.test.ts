import { describe, expect, it } from 'vitest';
import { countVariance, parseCountInput, systemQuantityMismatch } from '../stockCount';

describe('stockCount helpers', () => {
  it('parses comma and dot decimals, rejects junk and negatives', () => {
    expect(parseCountInput(' 2,5 ')).toBe(2.5);
    expect(parseCountInput('3')).toBe(3);
    expect(parseCountInput('')).toBeNull();
    expect(parseCountInput('-1')).toBeNull();
    expect(parseCountInput('abc')).toBeNull();
  });
  it('computes counted minus system without float drift', () => {
    expect(countVariance(0.3, '0.1')).toBe(0.2);
    expect(countVariance(2, '5.000000')).toBe(-3);
  });
  it('detects a server system quantity that differs from on-hand', () => {
    expect(systemQuantityMismatch('0', '5')).toBe(true);
    expect(systemQuantityMismatch('5.000000', 5)).toBe(false);
  });
});
