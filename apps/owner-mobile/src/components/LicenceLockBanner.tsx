import React from 'react';
import { View, Text, StyleSheet } from 'react-native';
import { Ionicons } from '@expo/vector-icons';
import { useTheme } from '../stores/ThemeContext';
import { licenceLockMessage } from '../licence/licenceLock';
import { useLicenceLock, useLicenceReason } from '../licence/useLicenceLock';
import { MIN_TOUCH_TARGET } from '../utils/contrast';

/**
 * Shown on every data screen (rendered by DataFreshnessBar) while the backend answers 402 with a
 * licence code. Text and icon use theme tokens, never a hard-coded colour, so it holds AA in
 * both themes. It has no button: retrying cannot lift a licence lock, so the only action is the
 * instruction to contact support, kept as readable text.
 */
export function LicenceLockBanner() {
  const { theme } = useTheme();
  const code = useLicenceLock();
  const reason = useLicenceReason();
  if (!code) return null;
  const { title, body } = licenceLockMessage(code, reason);
  return (
    <View
      style={[
        styles.container,
        { backgroundColor: theme.colors.surface, borderColor: theme.colors.warning },
      ]}
      accessible
      accessibilityRole="alert"
      accessibilityLabel={`${title}. ${body}`}
      accessibilityLiveRegion="polite"
    >
      <Ionicons name="lock-closed-outline" size={20} color={theme.colors.warning} />
      <View style={styles.texts}>
        <Text style={[styles.title, { color: theme.colors.text }]}>{title}</Text>
        <Text style={[styles.body, { color: theme.colors.textSecondary }]}>{body}</Text>
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  container: {
    flexDirection: 'row',
    alignItems: 'flex-start',
    gap: 10,
    minHeight: MIN_TOUCH_TARGET,
    padding: 12,
    marginHorizontal: 16,
    marginBottom: 8,
    borderRadius: 8,
    borderWidth: 1,
  },
  texts: { flex: 1, gap: 2 },
  title: { fontSize: 14, fontWeight: '700' },
  body: { fontSize: 13, lineHeight: 18 },
});
