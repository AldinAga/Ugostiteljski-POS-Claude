import { THEME_CONFIG } from '../constants';

/**
 * Pure color-selection logic for ErrorBoundary, split out of
 * components/ErrorBoundary.tsx so it can be unit-tested: that file imports
 * 'react-native' at module scope (and, transitively via crashReporter, expo
 * native modules), which vitest.config.ts deliberately does not render here —
 * see its header comment ("no React Native renderer, no native modules").
 *
 * ErrorBoundary renders outside ThemeProvider (it can catch an error thrown
 * BY ThemeProvider itself), so it can never call useTheme(); it derives its
 * palette from the OS color scheme and the same THEME_CONFIG tokens every
 * themed screen uses, instead of a hard-coded light-only palette that was
 * unreadable in dark mode.
 */
export function pickErrorBoundaryColors(isDark: boolean) {
  return (isDark ? THEME_CONFIG.dark : THEME_CONFIG.light).colors;
}
