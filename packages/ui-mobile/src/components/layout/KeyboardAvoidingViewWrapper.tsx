import React from 'react';
import {
  KeyboardAvoidingView,
  View,
  Platform,
  ViewStyle,
  StyleProp,
  StyleSheet,
} from 'react-native';
import { useTheme } from '../../theme';

interface KeyboardAvoidingViewWrapperProps {
  children: React.ReactNode;
  behavior?: 'height' | 'position' | 'padding';
  keyboardVerticalOffset?: number;
  style?: StyleProp<ViewStyle>;
  enabled?: boolean;
}

export const KeyboardAvoidingViewWrapper: React.FC<KeyboardAvoidingViewWrapperProps> = ({
  children,
  behavior,
  keyboardVerticalOffset,
  style,
  enabled = true,
}) => {
  const { theme } = useTheme();

  const defaultBehavior: 'height' | 'position' | 'padding' = Platform.select({
    ios: 'padding' as const,
    android: 'height' as const,
    default: 'height' as const,
  });

  return (
    <KeyboardAvoidingView
      behavior={enabled ? (behavior || defaultBehavior) : undefined}
      keyboardVerticalOffset={keyboardVerticalOffset}
      style={[
        styles.container,
        { backgroundColor: theme.colors.background },
        style,
      ]}
    >
      {children}
    </KeyboardAvoidingView>
  );
};

const styles = StyleSheet.create({
  container: {
    flex: 1,
  },
});
