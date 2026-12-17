import { describe, expect, it } from 'vitest';
import { modalAnimation } from './motion';

describe('modalAnimation', () => {
  it('slides normally and swaps instantly under reduce motion', () => {
    expect(modalAnimation(false)).toBe('slide');
    expect(modalAnimation(true)).toBe('none');
  });
});
