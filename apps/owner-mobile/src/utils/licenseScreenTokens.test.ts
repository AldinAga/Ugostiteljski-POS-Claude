import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';

vi.mock('../api/client', () => ({ apiClient: {} }));

import { THEME_CONFIG } from '../constants';
import { contrastRatio, MIN_TOUCH_TARGET } from './contrast';
import { toneColorKey, type BannerTone } from './license';

const screen = readFileSync(join(__dirname, '..', 'screens/LicenseScreen.tsx'), 'utf8');
const tones: BannerTone[] = ['notice', 'urgent', 'critical', 'expired'];

describe.each(['light', 'dark'] as const)('licence screen colours, %s theme', (mode) => {
  const c = THEME_CONFIG[mode].colors;

  it('body text passes 4.5:1 on background and surface', () => {
    for (const bg of [c.background, c.surface]) {
      for (const fg of [c.text, c.textSecondary]) {
        expect(contrastRatio(fg, bg)).toBeGreaterThanOrEqual(4.5);
      }
    }
  });

  it('every banner tone colour passes 4.5:1 as icon/outline on the card surface', () => {
    for (const tone of tones) {
      expect(contrastRatio(c[toneColorKey(tone)], c.surface)).toBeGreaterThanOrEqual(4.5);
    }
  });
});

describe('licence screen source guard', () => {
  it('uses theme tokens only, no hard-coded colours', () => {
    expect(screen).not.toMatch(/#[0-9a-fA-F]{3,8}\b/);
  });

  it('cards and rows keep the 44pt touch floor', () => {
    expect(MIN_TOUCH_TARGET).toBe(44);
    expect(screen).toMatch(/card: \{[^}]*minHeight: 44/);
    expect(screen).toMatch(/row: \{[^}]*minHeight: 44/);
  });

  it('the list is wired to the shared back-to-top button', () => {
    expect(screen).toMatch(/<ScrollView\s+\{\.\.\.scrollProps\}/);
    expect(screen).toMatch(/\{button\}/);
  });
});
