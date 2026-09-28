import { describe, expect, it } from 'vitest';
import { parseThemePreference, resolveThemeMode } from './theme';

describe('resolveThemeMode', () => {
  it('follows the system scheme when the preference is "system"', () => {
    expect(resolveThemeMode('system', 'dark')).toBe('dark');
    expect(resolveThemeMode('system', 'light')).toBe('light');
  });

  it('treats an unreported system scheme as light', () => {
    expect(resolveThemeMode('system', null)).toBe('light');
    expect(resolveThemeMode('system', undefined)).toBe('light');
    expect(resolveThemeMode('system', 'unspecified')).toBe('light');
  });

  it('lets an explicit choice override the system', () => {
    expect(resolveThemeMode('light', 'dark')).toBe('light');
    expect(resolveThemeMode('dark', 'light')).toBe('dark');
  });
});

describe('parseThemePreference', () => {
  it('defaults to following the system', () => {
    expect(parseThemePreference(null)).toBe('system');
    expect(parseThemePreference('garbage')).toBe('system');
  });

  it('keeps stored values, including the pre-"system" light/dark ones', () => {
    expect(parseThemePreference('dark')).toBe('dark');
    expect(parseThemePreference('light')).toBe('light');
    expect(parseThemePreference('system')).toBe('system');
  });
});
