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

// Loading/error text that replaces content must be announced, and cached numbers must carry
// their "Podaci od HH:MM" bar. Each pattern pins one fix so it cannot silently regress.
describe('live region and freshness guard', () => {
  it('CashSessionDetail announces loading/error and shows freshness for both resources', () => {
    const src = read('screens/CashSessionDetailScreen.tsx');
    expect(src).not.toMatch(/>Učitavanje\.\.\.<\/Text>/);
    expect(src.match(/accessibilityLiveRegion="polite"/g)?.length).toBeGreaterThanOrEqual(2); // errors now render via InlineErrorBanner (live region inside ScreenState)
    expect(src.match(/<InlineErrorBanner/g)?.length).toBe(2);
    expect(src).toMatch(/<DataFreshnessBar\s+lastUpdatedAt=\{summary\.lastUpdatedAt\}/);
    expect(src).toMatch(/<DataFreshnessBar\s+lastUpdatedAt=\{movements\.lastUpdatedAt\}/);
  });

  it('Dashboard live and top-items sections show their own freshness bar', () => {
    const src = read('screens/DashboardScreen.tsx');
    expect(src).toMatch(/<DataFreshnessBar\s+lastUpdatedAt=\{live\.lastUpdatedAt\}/);
    expect(src).toMatch(/<DataFreshnessBar\s+lastUpdatedAt=\{top\.lastUpdatedAt\}/);
  });

  it('Restaurants first load uses the announced LoadingState, not a bare spinner', () => {
    const src = read('screens/RestaurantsScreen.tsx');
    expect(src).toMatch(/<LoadingState message=/);
    expect(src).not.toMatch(/<ActivityIndicator/);
  });

  it('ErrorBoundary retry is a labelled button of at least 44pt', () => {
    const src = read('components/ErrorBoundary.tsx');
    expect(src).toMatch(/accessibilityRole="button"/);
    expect(src).toMatch(/minHeight: MIN_TOUCH_TARGET/);
  });
});
