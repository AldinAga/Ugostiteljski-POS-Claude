import React, { createContext, useContext, useMemo, useCallback } from 'react';
import { useColorScheme } from 'react-native';
import { Theme, ThemeMode, createTheme } from './theme';
import { lightColors, darkColors, Colors } from './colors';
import { typography, typographyDark, Typography } from './typography';

interface ThemeContextValue {
  theme: Theme;
  mode: ThemeMode;
  isDark: boolean;
  toggleTheme: () => void;
  setMode: (mode: ThemeMode) => void;
}

const ThemeContext = createContext<ThemeContextValue | undefined>(undefined);

interface ThemeProviderProps {
  children: React.ReactNode;
  initialMode?: ThemeMode;
}

export const ThemeProvider: React.FC<ThemeProviderProps> = ({
  children,
  initialMode,
}) => {
  const systemColorScheme = useColorScheme();
  const [mode, setMode] = React.useState<ThemeMode>(
    initialMode || (systemColorScheme === 'dark' ? 'dark' : 'light')
  );

  const theme = useMemo(() => {
    const colors = mode === 'dark' ? darkColors : lightColors;
    const typo = mode === 'dark' ? typographyDark : typography;
    return createTheme(colors, typo);
  }, [mode]);

  const toggleTheme = useCallback(() => {
    setMode((prev) => (prev === 'light' ? 'dark' : 'light'));
  }, []);

  const value = useMemo(
    () => ({
      theme,
      mode,
      isDark: mode === 'dark',
      toggleTheme,
      setMode,
    }),
    [theme, mode, toggleTheme]
  );

  return (
    <ThemeContext.Provider value={value}>
      {children}
    </ThemeContext.Provider>
  );
};

export const useTheme = (): ThemeContextValue => {
  const context = useContext(ThemeContext);
  if (!context) {
    throw new Error('useTheme must be used within a ThemeProvider');
  }
  return context;
};
