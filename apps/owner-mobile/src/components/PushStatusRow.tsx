import React from 'react';
import { View, Text, StyleSheet } from 'react-native';
import { useTheme } from '../stores/ThemeContext';
import { usePushStatus } from '../stores/PushStatusContext';
import { pushStatusLabel } from '../push/pushRegistration';

/**
 * Read-only on purpose: the old local on/off switch changed nothing on the
 * server. This shows what registration actually achieved, and the only real
 * "off" is the phone's own notification setting.
 */
export function PushStatusRow() {
  const { theme } = useTheme();
  const { status } = usePushStatus();
  const label = status ? pushStatusLabel(status) : 'Proverava se…';
  const tone =
    status?.state === 'registered'
      ? theme.colors.success
      : status?.state === 'error'
        ? theme.colors.error
        : theme.colors.textSecondary;
  return (
    <View style={styles.row} accessible accessibilityLabel={`Push obaveštenja: ${label}`}>
      <Text style={[styles.title, { color: theme.colors.text }]}>Push obaveštenja</Text>
      <Text style={[styles.value, { color: tone }]}>{label}</Text>
    </View>
  );
}

const styles = StyleSheet.create({
  row: { padding: 16, gap: 4, minHeight: 44 },
  title: { fontSize: 16, fontWeight: '500' },
  value: { fontSize: 13, lineHeight: 18 },
});
