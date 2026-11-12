import React from 'react';
import { View, Text, StyleSheet } from 'react-native';
import { useTheme } from '../stores/ThemeContext';
import type { CashCardSplit } from '../utils/dashboardStats';

/**
 * „Gotovina · Kartice“ — today's takings by how guests paid. Amounts sit side
 * by side with a dot in each method's colour, and the bar under them shows the
 * split; the words carry the meaning, the colours only reinforce it. Read as
 * one sentence by screen readers instead of four unrelated fragments.
 */
export function CashCardTile({ split }: { split: CashCardSplit }) {
  const { theme } = useTheme();
  const cardPercent = Math.round(split.cardShare * 100);

  return (
    <View
      accessible
      accessibilityLabel={`Gotovina ${split.cashValue}, kartice ${split.cardValue}. Kartice su ${cardPercent} odsto naplate.`}
      style={[
        styles.container,
        { backgroundColor: theme.colors.surface, borderColor: theme.colors.border },
      ]}
    >
      <Text style={[styles.title, { color: theme.colors.textSecondary }]}>Gotovina · Kartice</Text>
      <View style={styles.columns}>
        <View style={styles.column}>
          <View style={styles.labelRow}>
            <View style={[styles.dot, { backgroundColor: theme.colors.success }]} />
            <Text style={[styles.label, { color: theme.colors.textSecondary }]}>Gotovina</Text>
          </View>
          <Text style={[styles.value, { color: theme.colors.text, fontVariant: ['tabular-nums'] }]}>
            {split.cashValue}
          </Text>
        </View>
        <View style={styles.column}>
          <View style={styles.labelRow}>
            <View style={[styles.dot, { backgroundColor: theme.colors.accentText }]} />
            <Text style={[styles.label, { color: theme.colors.textSecondary }]}>Kartice</Text>
          </View>
          <Text style={[styles.value, { color: theme.colors.text, fontVariant: ['tabular-nums'] }]}>
            {split.cardValue}
          </Text>
        </View>
      </View>
      <View style={[styles.bar, { backgroundColor: theme.colors.border }]}>
        <View
          style={[
            styles.barCard,
            { backgroundColor: theme.colors.accentText, width: `${split.cardShare * 100}%` },
          ]}
        />
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  container: {
    borderRadius: 16,
    borderWidth: 1,
    padding: 16,
    gap: 10,
  },
  title: {
    fontSize: 13,
    fontWeight: '500',
  },
  columns: {
    flexDirection: 'row',
    gap: 16,
  },
  column: {
    flex: 1,
    gap: 2,
  },
  labelRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
  },
  dot: {
    width: 8,
    height: 8,
    borderRadius: 4,
  },
  label: {
    fontSize: 12,
  },
  value: {
    fontSize: 18,
    fontWeight: '700',
  },
  bar: {
    height: 6,
    borderRadius: 3,
    overflow: 'hidden',
  },
  barCard: {
    height: '100%',
    borderRadius: 3,
  },
});
