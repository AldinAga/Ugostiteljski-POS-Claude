import React from 'react';
import { View, Text, StyleSheet } from 'react-native';
import { useTheme } from '../stores/ThemeContext';

/** Read-only push status; Task 7 feeds it the real registration result. */
export function PushStatusRow({ label = 'Proverava se...' }: { label?: string }) {
  const { theme } = useTheme();
  return (
    <View style={styles.row} accessible accessibilityLabel={`Push obavestenja: ${label}`}>
      <Text style={[styles.title, { color: theme.colors.text }]}>Push obavestenja</Text>
      <Text style={[styles.value, { color: theme.colors.textSecondary }]}>{label}</Text>
    </View>
  );
}

const styles = StyleSheet.create({
  row: { padding: 16, gap: 4 },
  title: { fontSize: 16, fontWeight: '500' },
  value: { fontSize: 13, lineHeight: 18 },
});
