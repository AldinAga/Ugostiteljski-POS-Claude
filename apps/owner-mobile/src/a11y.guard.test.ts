import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

const read = (rel: string) => readFileSync(join(__dirname, rel), 'utf8');

// Controls that were once under 44pt. Each must size itself from MIN_TOUCH_TARGET so the
// floor lives in one place and a literal smaller number cannot creep back in.
describe('touch target guard', () => {
  it.each([
    ['components/FilterChips.tsx', /minHeight: MIN_TOUCH_TARGET/],
    ['components/ScreenState.tsx', /bannerRetryTarget: \{\s*minHeight: MIN_TOUCH_TARGET/],
    ['screens/LoginScreen.tsx', /linkButton: \{[^}]*minHeight: MIN_TOUCH_TARGET/s],
    ['screens/RestaurantsScreen.tsx', /retryTarget: \{ minHeight: MIN_TOUCH_TARGET/],
  ])('%s', (file, pattern) => {
    expect(read(file)).toMatch(pattern);
  });
});

describe('reduce motion guard', () => {
  it('the location sheet does not hard-code a slide animation', () => {
    const src = read('components/LocationSwitcher.tsx');
    expect(src).not.toMatch(/animationType="slide"/);
    expect(src).toMatch(/modalAnimation\(reduceMotion\)/);
  });
});
