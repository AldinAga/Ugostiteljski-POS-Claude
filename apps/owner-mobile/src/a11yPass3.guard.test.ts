import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';

vi.mock('./api/client', () => ({ apiClient: {} }));

import { THEME_CONFIG } from './constants';
import { contrastRatio } from './utils/contrast';

const read = (rel: string) => readFileSync(join(__dirname, rel), 'utf8');

// Login is a keyboard-driven form and ForgotPassword has no scroll; every other screen that
// scrolls must offer "Nazad na vrh". A new scrolling screen without it fails here.
const NO_BACK_TO_TOP = new Set(['LoginScreen.tsx']);

describe('Back to top on every scrolling screen', () => {
  const screens = readdirSync(join(__dirname, 'screens')).filter((f) => /Screen\.tsx$/.test(f));

  it.each(screens.filter((f) => !NO_BACK_TO_TOP.has(f)))('%s', (file) => {
    const src = read(`screens/${file}`);
    if (!/<(ScrollView|FlatList)\b/.test(src)) return;
    expect(src).toMatch(/useBackToTop\(\)/);
    expect(src).toMatch(/<(ScrollView|FlatList)\s[^>]*\{\.\.\.scrollProps\}|\{\.\.\.scrollProps\}/);
    expect(src).toMatch(/\{button\}/);
  });

  it('the button is labelled in Serbian, pinned to the safe area and honours reduced motion', () => {
    const src = read('components/BackToTop.tsx');
    expect(src).toMatch(/accessibilityLabel="Nazad na vrh"/);
    expect(src).toMatch(/insets\.bottom/);
    expect(src).toMatch(/isReduceMotionEnabled/);
  });
});

describe('header back button', () => {
  it('is a 44pt labelled button and replaces the default header back on the main stack', () => {
    const btn = read('components/HeaderBackButton.tsx');
    expect(btn).toMatch(/accessibilityRole="button"/);
    expect(btn).toMatch(/minHeight: MIN_TOUCH_TARGET/);
    expect(btn).toMatch(/minWidth: MIN_TOUCH_TARGET/);
    expect(read('navigation/MainNavigator.tsx')).toMatch(
      /headerLeft: \(\) => <HeaderBackButton \/>/
    );
  });
});

describe('Reports totals cards', () => {
  it('stacked cards drop the grid basis so they are not stretched on web', () => {
    expect(read('components/StatCard.tsx')).toMatch(
      /stackedContainer: \{\s*flexGrow: 0,\s*flexBasis: 'auto'/
    );
    const reports = read('screens/ReportsScreen.tsx');
    expect(reports).toMatch(/<StatCard\s+stacked\s+label="Ukupan promet"/);
    expect(reports).toMatch(/<StatCard stacked label="Broj računa"/);
  });
});

describe.each(['light', 'dark'] as const)('FilterChips outline, %s theme', (mode) => {
  const c = THEME_CONFIG[mode].colors;
  it('unselected chip outline passes 3:1 on the surface and the background', () => {
    expect(read('components/FilterChips.tsx')).toMatch(
      /isSelected \? theme\.colors\.primary : theme\.colors\.inputBorder/
    );
    for (const bg of [c.surface, c.background]) {
      expect(contrastRatio(c.inputBorder, bg)).toBeGreaterThanOrEqual(3);
    }
  });
});

describe.each(['light', 'dark'] as const)('Back to top button colours, %s theme', (mode) => {
  const c = THEME_CONFIG[mode].colors;
  it('arrow passes 3:1 on the fill, outline and focus ring pass 3:1 on the background', () => {
    expect(contrastRatio(c.onPrimary, c.primary)).toBeGreaterThanOrEqual(3);
    expect(contrastRatio(c.inputBorder, c.background)).toBeGreaterThanOrEqual(3);
    expect(contrastRatio(c.text, c.background)).toBeGreaterThanOrEqual(3);
  });
  it('the resting outline uses inputBorder, not the decorative border', () => {
    expect(read('components/BackToTop.tsx')).toMatch(
      /focused \? theme\.colors\.text : theme\.colors\.inputBorder/
    );
  });
});

describe('web document', () => {
  it('sets lang "sr" and a title, and App installs it', () => {
    const web = read('utils/webFonts.ts');
    expect(web).toMatch(/documentElement\.lang = 'sr'/);
    expect(web).toMatch(/document\.title = /);
    expect(read('App.tsx')).toMatch(/installWebDocument\(\);/);
  });
});
