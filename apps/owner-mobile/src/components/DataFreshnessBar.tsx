import React from 'react';
import { View, Text, StyleSheet } from 'react-native';
import { Ionicons } from '@expo/vector-icons';
import { useTheme } from '../stores/ThemeContext';
import { LicenceLockBanner } from './LicenceLockBanner';
import { useLicenceLock } from '../licence/useLicenceLock';
import { describeFreshness, freshnessAccessibilityLabel } from '../utils/freshness';

interface DataFreshnessBarProps {
  lastUpdatedAt: number | null;
  offline: boolean;
  /** Injectable clock so the label is deterministic in tests. */
  now?: number;
  /** Off by default: the navigator layout shows the banner. Only LicenseScreen opts in. */
  licenceBanner?: boolean;
}

/**
 * Phase 6 §38 (data freshness) + §39 (offline owner mobile).
 *
 * Sits at the top of every data-backed screen so a cached or lagging number is
 * never presented as if it were live. Colour alone does not carry the meaning:
 * the state is spelled out in text and in an accessibilityLabel.
 */
export function DataFreshnessBar({
  lastUpdatedAt,
  offline,
  now,
  licenceBanner = false,
}: DataFreshnessBarProps) {
  const { theme } = useTheme();
  const licenceLocked = useLicenceLock() !== null;
  const freshness = describeFreshness({
    licenceLocked,
    lastUpdatedAt,
    offline,
    now: now ?? Date.now(),
  });

  const color =
    freshness.state === 'offline'
      ? theme.colors.error
      : freshness.state === 'delayed'
        ? theme.colors.warning
        : theme.colors.success;

  const icon =
    freshness.state === 'offline'
      ? 'cloud-offline-outline'
      : freshness.state === 'delayed'
        ? 'time-outline'
        : 'checkmark-circle-outline';

  return (
    <>
      {licenceBanner ? <LicenceLockBanner /> : null}
      <View
        style={[styles.container, { backgroundColor: color + '1A', borderColor: color + '55' }]}
        accessible
        accessibilityRole="text"
        accessibilityLiveRegion="polite"
        accessibilityLabel={freshnessAccessibilityLabel(freshness)}
      >
        <Ionicons name={icon} size={16} color={color} />
        <Text style={[styles.label, { color }]}>{freshness.label}</Text>
        <Text style={[styles.detail, { color: theme.colors.textSecondary }]} numberOfLines={1}>
          {freshness.detail}
        </Text>
      </View>
    </>
  );
}

const styles = StyleSheet.create({
  container: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    paddingHorizontal: 12,
    paddingVertical: 8,
    marginHorizontal: 16,
    marginBottom: 8,
    borderRadius: 8,
    borderWidth: 1,
  },
  label: {
    fontSize: 12,
    fontWeight: '700',
  },
  detail: {
    fontSize: 12,
    flex: 1,
  },
});
