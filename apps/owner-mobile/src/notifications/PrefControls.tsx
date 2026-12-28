import React from 'react';
import { Text, StyleSheet, Switch, Pressable } from 'react-native';
import { useTheme } from '../stores/ThemeContext';
import { useWriteBlock } from '../licence/useLicenceLock';

// Controls of one preference. All of them are disabled up front while the licence is locked, so the
// owner never gets a 402 from pressing them; PrefLockReason shows the banner text once per row.

export function PrefSwitch(props: {
  label: string;
  on: boolean;
  busy: boolean;
  onToggle: (v: boolean) => void;
}) {
  const block = useWriteBlock();
  const disabled = props.busy || block !== null;
  return (
    <Switch
      value={props.on}
      disabled={disabled}
      onValueChange={props.onToggle}
      accessibilityRole="switch"
      accessibilityLabel={props.label}
      accessibilityState={{ checked: props.on, disabled }}
      style={styles.switch}
    />
  );
}

export function PrefSaveThreshold(props: { busy: boolean; onPress: () => void }) {
  const { theme } = useTheme();
  const block = useWriteBlock();
  const disabled = props.busy || block !== null;
  return (
    <Pressable
      onPress={props.onPress}
      disabled={disabled}
      accessibilityRole="button"
      accessibilityLabel="Sačuvaj prag"
      accessibilityState={{ disabled }}
      style={styles.retry}
    >
      <Text style={{ color: theme.colors.primary, fontWeight: '600', opacity: block ? 0.5 : 1 }}>
        Sačuvaj prag
      </Text>
    </Pressable>
  );
}

export function PrefLockReason() {
  const { theme } = useTheme();
  const block = useWriteBlock();
  if (!block) return null;
  return <Text style={[styles.reason, { color: theme.colors.textSecondary }]}>{block.text}</Text>;
}

const styles = StyleSheet.create({
  switch: { minHeight: 44, minWidth: 44 },
  retry: { minHeight: 44, justifyContent: 'center' },
  reason: { fontSize: 13, lineHeight: 18 },
});
