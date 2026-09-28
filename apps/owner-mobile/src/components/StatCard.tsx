import React from 'react';
import { View, Text, StyleSheet } from 'react-native';
import { useTheme } from '../stores/ThemeContext';
import type { DeltaTone } from '../utils/dashboardStats';

interface StatCardProps {
  label: string;
  value: string;
  change?: string;
  tone?: DeltaTone;
}

export function StatCard({ label, value, change, tone = 'neutral' }: StatCardProps) {
  const { theme } = useTheme();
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
        { backgroundColor: theme.colors.surface, borderColor: theme.colors.border },
      ]}
    >
      <Text style={[styles.label, { color: theme.colors.textSecondary }]}>{label}</Text>
      <Text style={[styles.value, { color: theme.colors.text }]}>{value}</Text>
      {change ? <Text style={[styles.change, { color: changeColor }]}>{change}</Text> : null}
    </View>
  );
}

const styles = StyleSheet.create({
  container: {
    borderRadius: 12,
    borderWidth: 1,
    padding: 16,
    flexDirection: 'column',
    gap: 4,
  },
  label: {
    fontSize: 13,
    fontWeight: '500',
  },
  value: {
    fontSize: 22,
    fontWeight: '700',
  },
  change: {
    fontSize: 12,
    fontWeight: '600',
  },
});
