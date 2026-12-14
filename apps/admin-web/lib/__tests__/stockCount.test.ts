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

import { stockCountErrorMessage } from '../stockCount';

describe('stockCountErrorMessage', () => {
  it('maps 400/404/409 to distinct Serbian messages', () => {
    const m = [400, 404, 409].map((status) => stockCountErrorMessage({ status }));
    expect(new Set(m).size).toBe(3);
    expect(m[0]).toMatch(/Količina/);
    expect(m[1]).toMatch(/nije pronađen/);
    expect(m[2]).toMatch(/Osvežite/);
  });
});
