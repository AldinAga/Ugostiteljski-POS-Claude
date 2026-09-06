import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import {
  applyTheme,
  getStoredTheme,
  getSystemTheme,
  persistTheme,
  resolveInitialTheme,
  THEME_STORAGE_KEY,
} from '../theme';

function mockMatchMedia(prefersDark: boolean) {
  vi.stubGlobal(
    'matchMedia',
    vi.fn((query: string) => ({
      matches: query.includes('prefers-color-scheme: dark') ? prefersDark : false,
      media: query,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    }))
  );
}

describe('theme resolution', () => {
  beforeEach(() => {
    localStorage.clear();
    document.documentElement.className = '';
    document.documentElement.style.colorScheme = '';
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  describe('getStoredTheme', () => {
    it.each(['light', 'dark'] as const)('returns the stored %s choice', (theme) => {
      localStorage.setItem(THEME_STORAGE_KEY, theme);
      expect(getStoredTheme()).toBe(theme);
    });

    it('returns null when nothing has been chosen', () => {
      expect(getStoredTheme()).toBeNull();
    });

    it('ignores a junk value rather than applying it as a class', () => {
      localStorage.setItem(THEME_STORAGE_KEY, 'neon');
      expect(getStoredTheme()).toBeNull();
    });

    it('returns null instead of throwing when storage is blocked', () => {
      vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => {
        throw new Error('blocked');
      });
      expect(getStoredTheme()).toBeNull();
    });
  });

  describe('getSystemTheme', () => {
    it('follows the OS preference', () => {
      mockMatchMedia(true);
      expect(getSystemTheme()).toBe('dark');
      mockMatchMedia(false);
      expect(getSystemTheme()).toBe('light');
    });
  });

  describe('resolveInitialTheme', () => {
    it('prefers an explicit choice over the OS preference', () => {
      mockMatchMedia(true);
      localStorage.setItem(THEME_STORAGE_KEY, 'light');
      expect(resolveInitialTheme()).toBe('light');
    });

    it('falls back to the OS preference when no choice was made', () => {
      mockMatchMedia(true);
      expect(resolveInitialTheme()).toBe('dark');
    });
  });

  describe('applyTheme', () => {
    it('puts the theme class on <html> — the switch every dark: utility keys off', () => {
      applyTheme('dark');
      expect(document.documentElement.classList.contains('dark')).toBe(true);
      expect(document.documentElement.classList.contains('light')).toBe(false);
      expect(document.documentElement.style.colorScheme).toBe('dark');
    });

    it('replaces the previous theme instead of stacking both classes', () => {
      applyTheme('dark');
      applyTheme('light');
      expect(document.documentElement.classList.contains('light')).toBe(true);
      expect(document.documentElement.classList.contains('dark')).toBe(false);
    });

    it('leaves unrelated classes alone', () => {
      document.documentElement.classList.add('js-enabled');
      applyTheme('dark');
      expect(document.documentElement.classList.contains('js-enabled')).toBe(true);
    });
  });

  describe('persistTheme', () => {
    it('stores the choice so it survives a reload', () => {
      persistTheme('dark');
      expect(localStorage.getItem(THEME_STORAGE_KEY)).toBe('dark');
    });

    it('does not throw when storage is unavailable', () => {
      vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
        throw new Error('blocked');
      });
      expect(() => persistTheme('dark')).not.toThrow();
    });
  });
});
