import React from 'react';
import { Text, TouchableOpacity, ActivityIndicator, StyleSheet } from 'react-native';
import { Ionicons } from '@expo/vector-icons';
import { useTheme } from '../stores/ThemeContext';
import { useWriteBlock } from '../licence/useLicenceLock';

/** "Potvrdi" button of an alert card. Disabled up front, with the lock text, while the licence is locked. */
export function AckAction(props: { title: string; busy: boolean; onPress: () => void }) {
  const { theme } = useTheme();
  const block = useWriteBlock();
  const disabled = props.busy || block !== null;
  return (
    <>
      <TouchableOpacity
        style={[
          styles.ackButton,
          { borderColor: theme.colors.accentText },
          block ? styles.dim : null,
        ]}
        onPress={props.onPress}
        disabled={disabled}
        accessibilityRole="button"
        accessibilityLabel={`Potvrdi obaveštenje: ${props.title}`}
        accessibilityHint={block ? block.text : 'Označava obaveštenje kao pročitano'}
        accessibilityState={{ disabled }}
      >
        {props.busy ? (
          <ActivityIndicator size="small" color={theme.colors.accentText} />
        ) : (
          <>
            <Ionicons name="checkmark" size={16} color={theme.colors.accentText} />
            <Text style={[styles.ackButtonText, { color: theme.colors.accentText }]}>Potvrdi</Text>
          </>
        )}
      </TouchableOpacity>
      {block ? (
        <Text style={[styles.reason, { color: theme.colors.textSecondary }]}>{block.text}</Text>
      ) : null}
    </>
  );
}

const styles = StyleSheet.create({
  ackButton: {
    marginTop: 12,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 6,
    minHeight: 44,
    borderRadius: 8,
    borderWidth: 1,
  },
  dim: { opacity: 0.5 },
  ackButtonText: { fontSize: 14, fontWeight: '600' },
  reason: { marginTop: 6, fontSize: 12, lineHeight: 17 },
});
