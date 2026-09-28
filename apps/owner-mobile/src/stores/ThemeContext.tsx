import React, { createContext, useContext, useState, useCallback, ReactNode } from 'react';
import { useColorScheme } from 'react-native';
import { useSecureStorage } from '../hooks/useSecureStorage';
import { STORAGE_KEYS, THEME_CONFIG } from '../constants';
import { Theme } from '../types';
import { ThemePreference, parseThemePreference, resolveThemeMode } from '../utils/theme';

interface ThemeContextType {
  isDark: boolean;
  theme: Theme;
  /** The user's choice; 'system' means "follow the OS". */
  preference: ThemePreference;
  setPreference: (preference: ThemePreference) => Promise<void>;
  toggleTheme: () => void;
  setTheme: (isDark: boolean) => Promise<void>;
}

const ThemeContext = createContext<ThemeContextType | undefined>(undefined);

interface ThemeProviderProps {
  children: ReactNode;
}

export function ThemeProvider({ children }: ThemeProviderProps) {
  const systemScheme = useColorScheme();
  const [preference, setPreferenceState] = useState<ThemePreference>('system');
  const { getItem, setItem } = useSecureStorage();

  const isDark = resolveThemeMode(preference, systemScheme) === 'dark';
  const theme = isDark ? THEME_CONFIG.dark : THEME_CONFIG.light;

  const setPreference = useCallback(
    async (next: ThemePreference) => {
      setPreferenceState(next);
      try {
        await setItem(STORAGE_KEYS.THEME, next);
      } catch (error) {
        console.error('Error saving theme preference:', error);
      }
    },
    [setItem]
  );

  const setTheme = useCallback(
    (dark: boolean) => setPreference(dark ? 'dark' : 'light'),
    [setPreference]
  );

  const toggleTheme = useCallback(() => {
    void setTheme(!isDark);
  }, [setTheme, isDark]);

  React.useEffect(() => {
    async function init() {
      try {
        setPreferenceState(parseThemePreference(await getItem(STORAGE_KEYS.THEME)));
      } catch (error) {
        console.error('Error loading theme:', error);
      }
    }
    init();
  }, [getItem]);

  return (
    <ThemeContext.Provider
      value={{ isDark, theme, preference, setPreference, toggleTheme, setTheme }}
    >
      {children}
    </ThemeContext.Provider>
  );
}

export function useTheme() {
  const context = useContext(ThemeContext);
  if (context === undefined) {
    throw new Error('useTheme must be used within a ThemeProvider');
  }
  return context;
}
