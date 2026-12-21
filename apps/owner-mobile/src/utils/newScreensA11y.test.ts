import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';

vi.mock('../api/client', () => ({ apiClient: {} }));

import { THEME_CONFIG } from '../constants';
import { contrastRatio } from './contrast';

const read = (rel: string) => readFileSync(join(__dirname, '..', rel), 'utf8');
const reports = read('screens/ReportsScreen.tsx');
const cogs = read('screens/CogsMarginScreen.tsx');

describe.each(['light', 'dark'] as const)(
  'CogsMargin and location comparison colours, %s theme',
  (mode) => {
    const c = THEME_CONFIG[mode].colors;
    const surfaces = [c.background, c.surface];

    it('text pairs used on these screens pass 4.5:1', () => {
      for (const bg of surfaces) {
        for (const fg of [c.text, c.textSecondary, c.success]) {
          expect(contrastRatio(fg, bg)).toBeGreaterThanOrEqual(4.5);
        }
      }
    });

    it('the margin warning icon and outline pass 3:1 on the card surface', () => {
      expect(contrastRatio(c.warning, c.surface)).toBeGreaterThanOrEqual(3);
    });

    it('the sort-direction button outline (inputBorder) passes 3:1; the decorative border does not', () => {
      for (const bg of surfaces) expect(contrastRatio(c.inputBorder, bg)).toBeGreaterThanOrEqual(3);
      expect(contrastRatio(c.border, c.surface)).toBeLessThan(3);
    });
  }
);

describe('location comparison source guard', () => {
  it('direction buttons draw their outline with inputBorder', () => {
    const buttons = reports.match(/<TouchableOpacity[\s\S]*?<\/TouchableOpacity>/g) ?? [];
    const dir = buttons.filter((b) => b.includes('styles.dirButton'));
    expect(dir.length).toBe(2);
    for (const b of dir) {
      expect(b).toMatch(/borderColor: theme\.colors\.inputBorder/);
      expect(b).not.toMatch(/borderColor: theme\.colors\.border\b/);
    }
  });

  it('the filter live region is always mounted, not nested under viewActive', () => {
    expect(reports).toMatch(/<View accessible accessibilityLiveRegion="polite">\s*\{viewActive \?/);
  });

  it('section titles are headings', () => {
    const titles = reports.match(/<Text\s[^>]*?style=\{\[styles\.comparisonTitle/g) ?? [];
    expect(titles.length).toBe(2);
    for (const t of titles) expect(t).toMatch(/accessibilityRole="header"/);
  });

  it('controls size from the shared 44pt floor', () => {
    expect(reports).toMatch(/searchInput: \{\s*minHeight: MIN_TOUCH_TARGET/);
    expect(reports).toMatch(/dirButton: \{\s*minHeight: MIN_TOUCH_TARGET/);
  });

  it('no hard-coded colours in either screen', () => {
    expect(cogs).not.toMatch(/#[0-9a-fA-F]{3,8}\b/);
    expect(reports).not.toMatch(/#[0-9a-fA-F]{3,8}\b/);
  });
});

describe('CogsMargin unknown state does not rely on colour', () => {
  it('prints the word Nepoznato and states it in the row label', () => {
    expect(cogs).toMatch(/item\.margin \?\? 'Nepoznato'/);
    expect(cogs).toMatch(/accessibilityLabel=\{item\.a11yLabel\}/);
  });

  it('the no-recipe warning carries an icon, text and an alert role', () => {
    expect(cogs).toMatch(/accessibilityRole="alert"/);
    expect(cogs).toMatch(/bez normativa \(receptura\)/);
  });
});
