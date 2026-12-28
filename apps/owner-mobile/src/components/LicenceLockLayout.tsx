import React from 'react';
import { View, StyleSheet } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { LicenceLockBanner } from './LicenceLockBanner';

/**
 * The one place the licence reason is shown for every signed-in screen. Navigators mount it through
 * `screenLayout`, so loading, error, empty and data states all sit under the same banner and no
 * screen has to remember it. The banner renders nothing unless a lock is active. LicenseScreen is the
 * only exemption (it has its own status banner and decides itself), see licenceLockEverywhere.guard.test.ts.
 */
export function LicenceLockLayout({
  children,
  safeTop = false,
}: {
  children: React.ReactNode;
  /** True for screens without a navigator header: keeps the banner out from under the status bar. */
  safeTop?: boolean;
}) {
  const insets = useSafeAreaInsets();
  return (
    <View style={styles.flex}>
      <View style={safeTop ? { paddingTop: insets.top } : undefined}>
        <LicenceLockBanner />
      </View>
      <View style={styles.flex}>{children}</View>
    </View>
  );
}

const styles = StyleSheet.create({ flex: { flex: 1 } });
