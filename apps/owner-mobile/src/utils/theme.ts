/**
 * Theme preference resolution. 'system' (the default) follows the OS setting —
 * useColorScheme() on native, prefers-color-scheme on web — so an owner who
 * runs their phone dark never lands on a white screen at night. 'light' and
 * 'dark' are explicit in-app overrides.
 */
export type ThemePreference = 'system' | 'light' | 'dark';
export type ThemeMode = 'light' | 'dark';

export const THEME_PREFERENCES: ReadonlyArray<{ value: ThemePreference; label: string }> = [
  { value: 'system', label: 'Sistem' },
  { value: 'light', label: 'Svetla' },
  { value: 'dark', label: 'Tamna' },
];

/** Anything unknown (older stored values, corrupted storage) falls back to 'system'. */
export function parseThemePreference(stored: string | null | undefined): ThemePreference {
  return stored === 'light' || stored === 'dark' || stored === 'system' ? stored : 'system';
}

/**
 * `systemScheme` is whatever useColorScheme() returned; it can be null or
 * 'unspecified' when the platform does not report one — treat that as light.
 */
export function resolveThemeMode(
  preference: ThemePreference,
  systemScheme: string | null | undefined
): ThemeMode {
  if (preference === 'light' || preference === 'dark') return preference;
  return systemScheme === 'dark' ? 'dark' : 'light';
}
