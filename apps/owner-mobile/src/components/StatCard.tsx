import React from 'react';
import { View, Text, StyleSheet } from 'react-native';
import { useTheme } from '../stores/ThemeContext';
import type { DeltaTone } from '../utils/dashboardStats';

interface StatCardProps {
  label: string;
  value: string;
  change?: string;
  tone?: DeltaTone;
  /**
   * 'hero' is the single prominent card (revenue): larger number, raised surface and an accent
   * edge. 'compact' is the default KPI tile and sizes itself to share a row with a sibling.
   */
  variant?: 'hero' | 'compact';
}

export function StatCard({
  label,
  value,
  change,
  tone = 'neutral',
  variant = 'compact',
}: StatCardProps) {
  const { theme } = useTheme();
  const hero = variant === 'hero';
  const changeColor =
    tone === 'positive'
      ? theme.colors.success
      : tone === 'negative'
        ? theme.colors.error
        : theme.colors.textSecondary;

  return (
    <View
      style={[
        styles.container,
        hero ? styles.heroContainer : styles.compactContainer,
        {
          backgroundColor: hero ? theme.colors.raised : theme.colors.surface,
          borderColor: theme.colors.border,
          borderRadius: theme.borderRadius.lg,
        },
        hero && { borderTopColor: theme.colors.primary, borderTopWidth: 3 },
      ]}
    >
      <Text style={[hero ? styles.heroLabel : styles.label, { color: theme.colors.textSecondary }]}>
        {label}
      </Text>
      <Text
        style={[
          hero ? styles.heroValue : styles.value,
          { color: theme.colors.text, fontVariant: ['tabular-nums'] },
        ]}
        numberOfLines={2}
        adjustsFontSizeToFit
        minimumFontScale={0.6}
      >
        {value}
      </Text>
      {change ? (
        <Text style={[styles.change, { color: changeColor, fontVariant: ['tabular-nums'] }]}>
          {change}
        </Text>
      ) : null}
    </View>
  );
}

const styles = StyleSheet.create({
  container: {
    borderWidth: 1,
    flexDirection: 'column',
  },
  compactContainer: {
    padding: 16,
    gap: 4,
    flexGrow: 1,
    flexBasis: '45%',
  },
  heroContainer: {
    padding: 24,
    gap: 6,
  },
  label: {
    fontSize: 13,
    fontWeight: '500',
  },
  heroLabel: {
    fontSize: 15,
    fontWeight: '500',
  },
  value: {
    fontSize: 24,
    fontWeight: '700',
    letterSpacing: -0.5,
  },
  heroValue: {
    fontSize: 40,
    fontWeight: '700',
    letterSpacing: -1,
    lineHeight: 46,
  },
  change: {
    fontSize: 13,
    fontWeight: '600',
  },
});
