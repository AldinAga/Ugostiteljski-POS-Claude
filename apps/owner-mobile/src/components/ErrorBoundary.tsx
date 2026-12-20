import React, { Component, ErrorInfo, ReactNode } from 'react';
import { View, Text, StyleSheet, TouchableOpacity, Platform, Appearance } from 'react-native';
import {
  createCrashReporter,
  createDurableCrashQueue,
  installGlobalCrashHandlers,
  type CrashReporter,
} from '../utils/crashReporter';
import { createDurableStore } from '../utils/durableStore';
import { pickErrorBoundaryColors } from '../utils/errorBoundaryTheme';
import { MIN_TOUCH_TARGET } from '../utils/contrast';

/**
 * Crash reporter for the owner app.
 *
 * Disabled unless EXPO_PUBLIC_CRASH_REPORT_URL is set. cloud-api does not
 * implement a crash-ingest route yet (see the header of utils/crashReporter.ts
 * and docs/crash-reporting.md for the contract it must implement), so the
 * default build reports nothing rather than sending every install at an
 * endpoint that 404s.
 *
 * The queue is backed by the same expo-file-system store the offline snapshot
 * cache already uses, so a crash on mobile data in a basement is retried the
 * next time the phone has signal — including after the owner force-quits the
 * app, which is what people actually do when a screen misbehaves.
 */
const crashQueue = createDurableCrashQueue(createDurableStore());

const reporter: CrashReporter = createCrashReporter({
  app: 'owner-mobile',
  appVersion: process.env.EXPO_PUBLIC_APP_VERSION || '0.1.0',
  endpoint: process.env.EXPO_PUBLIC_CRASH_REPORT_URL || undefined,
  storage: crashQueue,
  // Coarse platform bucket only. Never a device id, never an install id —
  // those would turn an anonymous crash report into a tracking identifier.
  platformTag: `owner-mobile/${Platform.OS}`,
});

if (reporter.enabled) {
  void crashQueue.hydrate().then(() => reporter.flush());
  // Chains onto RN's ErrorUtils global handler so a fatal JS error that never
  // reaches this boundary (e.g. in a native callback) is still reported —
  // see docs/crash-reporting.md's "Follow-ups" section.
  installGlobalCrashHandlers(reporter);
}

interface ErrorBoundaryProps {
  children: ReactNode;
}

interface ErrorBoundaryState {
  hasError: boolean;
  error: Error | null;
  errorInfo: ErrorInfo | null;
}

export class ErrorBoundary extends Component<ErrorBoundaryProps, ErrorBoundaryState> {
  constructor(props: ErrorBoundaryProps) {
    super(props);
    this.state = {
      hasError: false,
      error: null,
      errorInfo: null,
    };
  }

  static getDerivedStateFromError(error: Error): Partial<ErrorBoundaryState> {
    return { hasError: true, error };
  }

  componentDidCatch(error: Error, errorInfo: ErrorInfo): void {
    console.error('ErrorBoundary caught an error:', error, errorInfo);
    // Best-effort and never awaited: reporting must not turn a recoverable
    // render error into a dead boundary.
    void reporter.report(error, errorInfo.componentStack ?? undefined);
  }

  handleReset = (): void => {
    this.setState({ hasError: false, error: null, errorInfo: null });
  };

  render() {
    if (this.state.hasError) {
      // This boundary can catch a render error thrown by ThemeProvider
      // itself (or anything above it), so it can never rely on useTheme() —
      // there is no guarantee a ThemeProvider is still mounted above it. It
      // reads the OS scheme directly and picks from the same THEME_CONFIG
      // tokens every themed screen uses, instead of hard-coded light colours
      // that were unreadable in dark mode.
      const isDark = Appearance.getColorScheme() === 'dark';
      const colors = pickErrorBoundaryColors(isDark);
      const styles = getStyles(colors);
      return (
        <View style={styles.container}>
          <Text style={styles.title}>Nešto je pošlo po zlu</Text>
          <Text style={styles.message}>
            Dogodila se nepoznata greška. Pokušajte ponovo ili kontaktirajte podršku.
          </Text>
          {__DEV__ && this.state.error && (
            <View style={styles.debugContainer}>
              <Text style={styles.debugText}>{this.state.error.message}</Text>
            </View>
          )}
          <TouchableOpacity
            style={styles.button}
            onPress={this.handleReset}
            accessibilityRole="button"
            accessibilityLabel="Probaj ponovo"
          >
            <Text style={styles.buttonText}>Probaj ponovo</Text>
          </TouchableOpacity>
        </View>
      );
    }

    return this.props.children;
  }
}

type ThemeColors = ReturnType<typeof pickErrorBoundaryColors>;

/** Exported for testing: proves the boundary never falls back to a
 * hard-coded palette and always derives its styles from the active
 * THEME_CONFIG tokens (readable in both light and dark). */
export const getStyles = (colors: ThemeColors) =>
  StyleSheet.create({
    container: {
      flex: 1,
      justifyContent: 'center',
      alignItems: 'center',
      padding: 32,
      backgroundColor: colors.background,
    },
    title: {
      fontSize: 24,
      fontWeight: '700',
      color: colors.text,
      marginBottom: 16,
    },
    message: {
      fontSize: 16,
      color: colors.textSecondary,
      textAlign: 'center',
      lineHeight: 24,
      marginBottom: 24,
    },
    debugContainer: {
      backgroundColor: colors.surface,
      borderWidth: 1,
      borderColor: colors.error,
      padding: 12,
      borderRadius: 8,
      marginBottom: 24,
      width: '100%',
    },
    debugText: {
      color: colors.error,
      fontSize: 13,
    },
    button: {
      backgroundColor: colors.primary,
      paddingHorizontal: 32,
      paddingVertical: 12,
      borderRadius: 8,
      minHeight: MIN_TOUCH_TARGET,
      justifyContent: 'center',
    },
    buttonText: {
      color: colors.onPrimary,
      fontSize: 16,
      fontWeight: '600',
    },
  });
