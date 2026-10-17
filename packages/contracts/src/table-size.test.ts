import { describe, expect, it } from 'vitest';
import {
  TABLE_SIZE_DEFAULTS,
  TABLE_SIZE_MAX_FACTOR,
  TABLE_SIZE_MIN_FACTOR,
  clampSize,
  isTableShape,
  isUsableSize,
  sizeBounds,
} from './table-size';

/**
 * These numbers are a contract between three apps: cloud-api rejects what admin-web would
 * draw and pos-web scales by them. Changing one is a product decision (every stored
 * floor plan is measured against it), so the test pins the values rather than recomputing them.
 */
describe('table size contract', () => {
  it("pins the default size of each shape (today's visual sizes)", () => {
    expect(TABLE_SIZE_DEFAULTS).toEqual({
      round: { w: 84, h: 84 },
      square: { w: 84, h: 84 },
      rectangle: { w: 128, h: 64 },
    });
  });

  it('pins the factors at half to three times the default', () => {
    expect(TABLE_SIZE_MIN_FACTOR).toBe(0.5);
    expect(TABLE_SIZE_MAX_FACTOR).toBe(3);
  });

  it('derives per-shape bounds from the defaults', () => {
    expect(sizeBounds('round')).toEqual({ minW: 42, maxW: 252, minH: 42, maxH: 252 });
    expect(sizeBounds('rectangle')).toEqual({ minW: 64, maxW: 384, minH: 32, maxH: 192 });
  });

  it('gives a shapeless or unknown-shape table the widest range', () => {
    const widest = { minW: 42, maxW: 384, minH: 32, maxH: 252 };
    expect(sizeBounds(undefined)).toEqual(widest);
    expect(sizeBounds(null)).toEqual(widest);
    expect(sizeBounds('hexagon')).toEqual(widest);
  });

  it('clamps into the bounds and rounds', () => {
    expect(clampSize('rectangle', { w: 9999, h: 1 })).toEqual({ w: 384, h: 32 });
    expect(clampSize('square', { w: 100.4, h: 99.6 })).toEqual({ w: 100, h: 100 });
  });

  it('gives a round table a single diameter', () => {
    expect(clampSize('round', { w: 100, h: 60 })).toEqual({ w: 100, h: 100 });
    expect(clampSize('round', { w: 1, h: 1 })).toEqual({ w: 42, h: 42 });
  });

  it('recognises usable sizes and shapes', () => {
    expect(isUsableSize({ w: 1, h: 2 })).toBe(true);
    for (const bad of [
      null,
      undefined,
      5,
      {},
      { w: 1 },
      { w: '1', h: 2 },
      { w: NaN, h: 1 },
      { w: 1, h: Infinity },
    ]) {
      expect(isUsableSize(bad)).toBe(false);
    }
    expect(isTableShape('round')).toBe(true);
    expect(isTableShape('toString')).toBe(false);
    expect(isTableShape(undefined)).toBe(false);
  });
});
