import { describe, expect, it } from 'vitest';
import { layoutTopInset, screenTopInset } from './topInset';

const total = (hasHeader: boolean, banner: boolean) =>
  layoutTopInset(hasHeader, banner, 44) + screenTopInset(hasHeader, banner, 44);

describe('top safe-area inset is applied exactly once', () => {
  it('no header, no banner: the screen pads, the layout does not', () => {
    expect(layoutTopInset(false, false, 44)).toBe(0);
    expect(screenTopInset(false, false, 44)).toBe(44);
  });
  it('no header, banner shown: the layout pads above the banner, the screen does not', () => {
    expect(layoutTopInset(false, true, 44)).toBe(44);
    expect(screenTopInset(false, true, 44)).toBe(0);
  });
  it('header, no banner: nobody pads (the header owns the inset)', () => {
    expect(total(true, false)).toBe(0);
  });
  it('header, banner shown: nobody pads', () => {
    expect(total(true, true)).toBe(0);
  });
  it('headerless screens never get the inset twice', () => {
    expect(total(false, false)).toBe(44);
    expect(total(false, true)).toBe(44);
  });
});
