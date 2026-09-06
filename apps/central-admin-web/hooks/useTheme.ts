'use client';

import { useCallback, useEffect, useState } from 'react';
import { applyTheme, persistTheme, resolveInitialTheme, type Theme } from '@/lib/theme';

/**
 * Reads and toggles the active theme.
 *
 * `theme` starts as `null` and is filled in on mount rather than being read
 * during render: the server has no localStorage and no media query, so
 * resolving there would both throw and produce markup that disagrees with the
 * client. Callers use the null state to render a stable placeholder for the
 * first paint — the theme itself is already correct by then, because
 * ThemeScript put the class on <html> before React ran.
 */
export function useTheme() {
  const [theme, setThemeState] = useState<Theme | null>(null);

  useEffect(() => {
    // ThemeScript already applied this; re-resolving keeps React's copy in
    // sync with the DOM rather than assuming a default.
    setThemeState(resolveInitialTheme());
  }, []);

  const setTheme = useCallback((next: Theme) => {
    applyTheme(next);
    persistTheme(next);
    setThemeState(next);
  }, []);

  const toggleTheme = useCallback(() => {
    setThemeState((current) => {
      const next: Theme = current === 'dark' ? 'light' : 'dark';
      applyTheme(next);
      persistTheme(next);
      return next;
    });
  }, []);

  return { theme, setTheme, toggleTheme };
}
