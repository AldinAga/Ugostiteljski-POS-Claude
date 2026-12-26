import React from 'react';
import { View, Text, StyleSheet, ActivityIndicator, TouchableOpacity } from 'react-native';
import { Ionicons } from '@expo/vector-icons';
import { useTheme } from '../stores/ThemeContext';
import { MIN_TOUCH_TARGET } from '../utils/contrast';
import { LicenceLockBanner } from './LicenceLockBanner';

/**
 * The three non-data states every data-backed screen in this app owes the
 * user, so none of them degrades into a bare spinner or a blank list.
 *
 * All three are announced to screen readers, and the retry affordance is a
 * labelled button rather than a bare tappable line of text.
 */

interface LoadingStateProps {
  message?: string;
}

export function LoadingState({ message = 'Učitavanje...' }: LoadingStateProps) {
  const { theme } = useTheme();
  return (
    <View
      style={[styles.container, { backgroundColor: theme.colors.background }]}
      accessible
      accessibilityRole="progressbar"
      accessibilityLabel={message}
      accessibilityLiveRegion="polite"
    >
      <ActivityIndicator size="large" color={theme.colors.accentText} />
      <Text style={[styles.message, { color: theme.colors.textSecondary }]}>{message}</Text>
    </View>
  );
}

interface ErrorStateProps {
  message: string;
  onRetry?: () => void;
  retryLabel?: string;
  /** Set false when a DataFreshnessBar already rendered above carries the licence banner. */
  licenceBanner?: boolean;
}

export function ErrorState({
  message,
  onRetry,
  retryLabel = 'Pokušaj ponovo',
  licenceBanner = true,
}: ErrorStateProps) {
  const { theme } = useTheme();
  return (
    <View
      style={[styles.container, { backgroundColor: theme.colors.background }]}
      accessibilityLiveRegion="polite"
    >
      <Ionicons name="alert-circle-outline" size={56} color={theme.colors.error} />
      <Text style={[styles.title, { color: theme.colors.text }]} accessibilityRole="header">
        Greška pri učitavanju
      </Text>
      <Text style={[styles.message, { color: theme.colors.textSecondary }]}>{message}</Text>
      {/* Renders nothing unless a licence lock is active; then it names who to contact. */}
      {licenceBanner ? <LicenceLockBanner /> : null}
      {onRetry ? (
        <TouchableOpacity
          style={[styles.retryButton, { backgroundColor: theme.colors.primary }]}
          onPress={onRetry}
          accessibilityRole="button"
          accessibilityLabel={retryLabel}
          accessibilityHint="Ponovo učitava podatke sa servera"
        >
          <Text style={[styles.retryButtonText, { color: theme.colors.onPrimary }]}>
            {retryLabel}
          </Text>
        </TouchableOpacity>
      ) : null}
    </View>
  );
}

interface EmptyStateProps {
  icon?: keyof typeof Ionicons.glyphMap;
  title: string;
  description?: string;
}

export function EmptyState({ icon = 'file-tray-outline', title, description }: EmptyStateProps) {
  const { theme } = useTheme();
  return (
    <View style={styles.container} accessible accessibilityLabel={`${title}. ${description ?? ''}`}>
      <Ionicons name={icon} size={56} color={theme.colors.textSecondary} />
      <Text style={[styles.title, { color: theme.colors.text }]}>{title}</Text>
      {description ? (
        <Text style={[styles.message, { color: theme.colors.textSecondary }]}>{description}</Text>
      ) : null}
    </View>
  );
}

interface NotEntitledStateProps {
  feature: string;
  plan: 'Starter' | 'Pro' | 'Enterprise';
}

/** Plan gate, not an error: no retry button, because retrying cannot help. */
export function NotEntitledState({ feature, plan }: NotEntitledStateProps) {
  return (
    <EmptyState
      icon="lock-closed-outline"
      title="Nije u vašem paketu"
      description={`${feature} je dostupno od paketa ${plan}. Obratite se podršci za promenu paketa.`}
    />
  );
}

/** Inline non-fatal banner: data is on screen, but the last refresh failed. */
export function InlineErrorBanner({ message, onRetry }: ErrorStateProps) {
  const { theme } = useTheme();
  return (
    <View
      style={[
        styles.banner,
        { backgroundColor: theme.colors.error + '1A', borderColor: theme.colors.error + '55' },
      ]}
      accessibilityLiveRegion="polite"
    >
      <Text style={[styles.bannerText, { color: theme.colors.error }]}>{message}</Text>
      {onRetry ? (
        <TouchableOpacity
          style={styles.bannerRetryTarget}
          onPress={onRetry}
          accessibilityRole="button"
          accessibilityLabel="Pokušaj ponovo"
        >
          <Text style={[styles.bannerRetry, { color: theme.colors.accentText }]}>
            Pokušaj ponovo
          </Text>
        </TouchableOpacity>
      ) : null}
    </View>
  );
}

const styles = StyleSheet.create({
  container: {
    flex: 1,
    justifyContent: 'center',
    alignItems: 'center',
    padding: 32,
    gap: 12,
  },
  title: {
    fontSize: 16,
    fontWeight: '600',
    textAlign: 'center',
  },
  message: {
    fontSize: 14,
    lineHeight: 20,
    textAlign: 'center',
  },
  retryButton: {
    marginTop: 8,
    paddingHorizontal: 20,
    paddingVertical: 10,
    borderRadius: 8,
    minHeight: MIN_TOUCH_TARGET,
    justifyContent: 'center',
  },
  bannerRetryTarget: {
    minHeight: MIN_TOUCH_TARGET,
    justifyContent: 'center',
  },
  retryButtonText: {
    fontSize: 14,
    fontWeight: '600',
  },
  banner: {
    marginHorizontal: 16,
    marginBottom: 8,
    padding: 12,
    borderRadius: 8,
    borderWidth: 1,
    gap: 4,
  },
  bannerText: {
    fontSize: 13,
  },
  bannerRetry: {
    fontSize: 13,
    fontWeight: '600',
  },
});
