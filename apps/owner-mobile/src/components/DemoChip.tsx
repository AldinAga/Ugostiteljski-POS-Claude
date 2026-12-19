import React from 'react';
import { StyleSheet, Text, View } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { useTheme } from '../stores/ThemeContext';
import { useAuth } from '../stores/AuthContext';
import { demoChipPresentation } from '../utils/demoTenant';

/**
 * Traka sa DEMO oznakom iznad cele navigacije. Nije dugme i nema zatvaranja.
 * Visina uključuje gornji safe-area razmak; RootNavigator ga zato nuli za ekrane ispod.
 */
export function DemoChip() {
  const { theme } = useTheme();
  const { isDemo } = useAuth();
  const insets = useSafeAreaInsets();
  const p = demoChipPresentation(isDemo, theme.colors);
  if (!p) return null;
  return (
    <View
      style={[styles.strip, { backgroundColor: theme.colors.surface, paddingTop: insets.top + 4 }]}
    >
      <View
        accessible
        accessibilityRole="text"
        accessibilityLabel={p.accessibilityLabel}
        style={[styles.chip, { backgroundColor: p.backgroundColor }]}
      >
        <Text style={[styles.text, { color: p.color }]} importantForAccessibility="no">
          {p.label}
        </Text>
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  strip: { alignItems: 'center', paddingBottom: 4 },
  chip: { paddingHorizontal: 12, paddingVertical: 2, borderRadius: 9999 },
  text: { fontSize: 12, fontWeight: '700', letterSpacing: 1 },
});
