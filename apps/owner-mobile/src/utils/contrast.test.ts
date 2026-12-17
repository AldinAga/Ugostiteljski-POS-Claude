import { describe, expect, it } from 'vitest';
import { THEME_CONFIG } from '../constants';
import { blendOver, contrastRatio, MIN_TOUCH_TARGET } from './contrast';

const TEXT_MIN = 4.5;
const UI_MIN = 3;
// The status badges render `color + '20'` (0x20 / 255) behind text of the same colour.
const BADGE_ALPHA = 0x20 / 255;
const BANNER_ALPHA = 0x1a / 255;

describe('contrastRatio', () => {
  it('matches the WCAG reference values', () => {
    expect(contrastRatio('#000000', '#FFFFFF')).toBeCloseTo(21, 5);
    expect(contrastRatio('#777777', '#FFFFFF')).toBeCloseTo(4.48, 2);
    expect(contrastRatio('#FFFFFF', '#FFFFFF')).toBeCloseTo(1, 5);
  });
});

describe.each(['light', 'dark'] as const)('%s theme colour pairs', (mode) => {
  const c = THEME_CONFIG[mode].colors;
  const surfaces = [c.background, c.surface, c.raised];

  it('body text colours pass 4.5:1 on every surface', () => {
    for (const fg of [c.text, c.textSecondary, c.textMuted, c.accentText]) {
      for (const bg of surfaces) expect(contrastRatio(fg, bg)).toBeGreaterThanOrEqual(TEXT_MIN);
    }
  });

  it('status colours pass 4.5:1 as text on plain surfaces and inside their own tinted badge', () => {
    for (const fg of [c.error, c.success, c.warning, c.secondary, c.info]) {
      for (const bg of surfaces) {
        expect(contrastRatio(fg, bg)).toBeGreaterThanOrEqual(TEXT_MIN);
        expect(contrastRatio(fg, blendOver(fg, bg, BADGE_ALPHA))).toBeGreaterThanOrEqual(TEXT_MIN);
      }
    }
  });

  it('the retry link (accentText) stays readable on the error banner tint', () => {
    for (const bg of surfaces) {
      expect(
        contrastRatio(c.accentText, blendOver(c.error, bg, BANNER_ALPHA))
      ).toBeGreaterThanOrEqual(TEXT_MIN);
    }
  });

  it('text on filled buttons passes 4.5:1', () => {
    expect(contrastRatio(c.onPrimary, c.primary)).toBeGreaterThanOrEqual(TEXT_MIN);
    expect(contrastRatio(c.onError, c.error)).toBeGreaterThanOrEqual(TEXT_MIN);
  });

  it('input outlines pass 3:1 against the field surface and the screen background', () => {
    expect(contrastRatio(c.inputBorder, c.surface)).toBeGreaterThanOrEqual(UI_MIN);
    expect(contrastRatio(c.inputBorder, c.background)).toBeGreaterThanOrEqual(UI_MIN);
  });
});

describe('touch target floor', () => {
  it('is at least 44', () => {
    expect(MIN_TOUCH_TARGET).toBeGreaterThanOrEqual(44);
  });
});
