import { describe, it, expect } from 'vitest';
import { shouldShowBackToTop } from './backToTop';

describe('shouldShowBackToTop', () => {
  it('stays hidden on the first screenful', () => {
    expect(shouldShowBackToTop(0, 800)).toBe(false);
    expect(shouldShowBackToTop(800, 800)).toBe(false);
  });

  it('appears once the user scrolled past one viewport', () => {
    expect(shouldShowBackToTop(801, 800)).toBe(true);
  });

  it('stays hidden before the viewport has been measured', () => {
    expect(shouldShowBackToTop(5000, 0)).toBe(false);
  });
});
