import React, { useEffect, useState } from 'react';
import { StatusBar, View, ActivityIndicator, StyleSheet, Platform } from 'react-native';
import { purgeLegacyWebKeys } from './utils/legacyKeys';
import { SafeAreaProvider } from 'react-native-safe-area-context';
import { GestureHandlerRootView } from 'react-native-gesture-handler';
import * as SplashScreen from 'expo-splash-screen';
import { NavigationContainer } from '@react-navigation/native';

import { RootNavigator } from './navigation/RootNavigator';
import * as Notifications from 'expo-notifications';
import { AuthProvider } from './stores/AuthContext';
import { PushStatusProvider } from './stores/PushStatusContext';
import { ThemeProvider, useTheme } from './stores/ThemeContext';
import { ErrorBoundary } from './components/ErrorBoundary';
import { DeepLinkHandler } from './components/DeepLinkHandler';
import { THEME_CONFIG } from './constants';
import { hydrateLicenceLock } from './licence/licenceLock';
import { hydrateSnapshots } from './utils/snapshotCache';
import { hydratePreferences } from './utils/preferences';
import { FONT_FAMILY, installWebDocument, installWebFonts } from './utils/webFonts';

// Prevent splash screen from auto-hiding
SplashScreen.preventAutoHideAsync();

// Geist on web (react-native-web would otherwise fall back to the system font).
installWebFonts();
installWebDocument();

// Show alerts that arrive while the app is open, too. Module scope: set once,
// before any notification can be delivered.
Notifications.setNotificationHandler({
  handleNotification: async () => ({
    shouldShowAlert: true,
    shouldPlaySound: true,
    shouldSetBadge: true,
  }),
});

function AppContent() {
  const { isDark } = useTheme();
  const [isReady, setIsReady] = useState(false);

  useEffect(() => {
    async function prepare() {
      try {
        // Restore the durable offline snapshot cache and the saved filter
        // selections BEFORE the navigator mounts (§39). Doing it here, behind
        // the existing splash gate, means no screen ever renders against an
        // empty cache that is about to become non-empty, and no filter flashes
        // its default before the stored value arrives. Neither call rejects.
        await Promise.all([hydrateSnapshots(), hydratePreferences(), hydrateLicenceLock()]);
        if (Platform.OS === 'web') {
          let storage: Storage | null = null;
          try {
            storage = typeof window !== 'undefined' ? window.localStorage : null;
          } catch {
            storage = null;
          }
          purgeLegacyWebKeys(storage);
        }
      } catch (e) {
        console.warn('Error during app preparation:', e);
      } finally {
        setIsReady(true);
        SplashScreen.hideAsync();
      }
    }

    prepare();
  }, []);

  const theme = isDark ? THEME_CONFIG.dark : THEME_CONFIG.light;

  if (!isReady) {
    return (
      <View style={[styles.loading, { backgroundColor: theme.colors.background }]}>
        <ActivityIndicator size="large" color={theme.colors.accentText} />
      </View>
    );
  }

  return (
    <NavigationContainer
      theme={{
        dark: isDark,
        colors: {
          primary: theme.colors.accentText,
          background: theme.colors.background,
          card: theme.colors.surface,
          text: theme.colors.text,
          border: theme.colors.border,
          notification: theme.colors.error,
        },
        fonts: {
          regular: { fontFamily: FONT_FAMILY, fontWeight: '400' },
          medium: { fontFamily: FONT_FAMILY, fontWeight: '500' },
          bold: { fontFamily: FONT_FAMILY, fontWeight: '700' },
          heavy: { fontFamily: FONT_FAMILY, fontWeight: '900' },
        },
      }}
    >
      <StatusBar
        barStyle={isDark ? 'light-content' : 'dark-content'}
        backgroundColor={theme.colors.background}
      />
      <DeepLinkHandler>
        <RootNavigator />
      </DeepLinkHandler>
    </NavigationContainer>
  );
}

export default function App() {
  return (
    <GestureHandlerRootView style={styles.container}>
      <SafeAreaProvider>
        <ThemeProvider>
          <PushStatusProvider>
            <AuthProvider>
              <ErrorBoundary>
                <AppContent />
              </ErrorBoundary>
            </AuthProvider>
          </PushStatusProvider>
        </ThemeProvider>
      </SafeAreaProvider>
    </GestureHandlerRootView>
  );
}

const styles = StyleSheet.create({
  container: {
    flex: 1,
  },
  loading: {
    flex: 1,
    justifyContent: 'center',
    alignItems: 'center',
  },
});
