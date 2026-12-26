import React from 'react';
import { Pressable, StyleSheet, Text } from 'react-native';
import { Ionicons } from '@expo/vector-icons';
import { useNavigation } from '@react-navigation/native';
import { useTheme } from '../stores/ThemeContext';
import { MIN_TOUCH_TARGET } from '../utils/contrast';

/** Stack header back control. The default one is about 30pt, below the 44pt touch floor. */
export function HeaderBackButton() {
  const { theme } = useTheme();
  const navigation = useNavigation();
  if (!navigation.canGoBack()) return null;

  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel="Nazad"
      onPress={() => navigation.goBack()}
      hitSlop={4}
      style={styles.button}
    >
      <Ionicons name="chevron-back" size={24} color={theme.colors.text} />
      <Text style={[styles.label, { color: theme.colors.text }]}>Nazad</Text>
    </Pressable>
  );
}

const styles = StyleSheet.create({
  button: {
    minWidth: MIN_TOUCH_TARGET,
    minHeight: MIN_TOUCH_TARGET,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
  },
  label: { fontSize: 16 },
});
