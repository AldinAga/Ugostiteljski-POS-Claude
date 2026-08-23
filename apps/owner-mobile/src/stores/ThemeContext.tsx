import React, { createContext, useContext, useState, useCallback, ReactNode } from 'react';
import { useSecureStorage } from '../hooks/useSecureStorage';
import { STORAGE_KEYS, THEME_CONFIG } from '../constants';
import { Theme } from '../types';

interface ThemeContextType {
  isDark: boolean;
  theme: Theme;
  toggleTheme: () => void;
  setTheme: (isDark: boolean) => Promise<void>;
}

const ThemeContext = createContext<ThemeContextType | undefined>(undefined);

interface ThemeProviderProps {
  children: ReactNode;
}

export function ThemeProvider({ children }: ThemeProviderProps) {
  const [isDark, setIsDark] = useState(false);
  const { getItem, setItem } = useSecureStorage();

  const theme = isDark ? THEME_CONFIG.dark : THEME_CONFIG.light;

  const toggleTheme = useCallback(() => {
    setIsDark((prev) => !prev);
  }, []);

  const setTheme = useCallback(
    async (dark: boolean) => {
      setIsDark(dark);
      try {
        await setItem(STORAGE_KEYS.THEME, dark ? 'dark' : 'light');
      } catch (error) {
        console.error('Error saving theme preference:', error);
      }
    },
    [setItem]
  );

  // Initialize theme from storage
  React.useEffect(() => {
    async function init() {
      try {
        const savedTheme = await getItem(STORAGE_KEYS.THEME);
        if (savedTheme === 'dark') {
          setIsDark(true);
        }
      } catch (error) {
        console.error('Error loading theme:', error);
      }
    }
    init();
  }, [getItem]);

  return (
    <ThemeContext.Provider value={{ isDark, theme, toggleTheme, setTheme }}>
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
