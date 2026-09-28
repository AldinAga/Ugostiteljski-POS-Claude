import { describe, expect, it } from 'vitest';
import { pickErrorBoundaryColors } from './errorBoundaryTheme';
import { THEME_CONFIG } from '../constants';

describe('pickErrorBoundaryColors', () => {
  it('uses the light palette when isDark is false', () => {
    expect(pickErrorBoundaryColors(false)).toEqual(THEME_CONFIG.light.colors);
  });

  it('uses the dark palette when isDark is true, never the hard-coded light colours', () => {
    const colors = pickErrorBoundaryColors(true);
    expect(colors).toEqual(THEME_CONFIG.dark.colors);
    // The defect this replaces: background/text stayed '#F9FAFB'/'#111827'
    // (light) regardless of scheme, which is unreadable against a dark
    // system chrome. Assert they actually differ from the light tokens.
    expect(colors.background).not.toBe(THEME_CONFIG.light.colors.background);
    expect(colors.text).not.toBe(THEME_CONFIG.light.colors.text);
  });
});
