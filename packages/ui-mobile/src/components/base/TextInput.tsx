import React, { useState } from 'react';
import {
  TextInput as RNTextInput,
  View,
  Text,
  StyleSheet,
  TextInputProps as RNTextInputProps,
  ViewStyle,
  TextStyle,
} from 'react-native';
import { useTheme } from '../../theme';

export type TextInputVariant = 'filled' | 'outlined' | 'underlined';

interface TextInputProps extends Omit<RNTextInputProps, 'style'> {
  label?: string;
  error?: string;
  helperText?: string;
  leftIcon?: React.ReactNode;
  rightIcon?: React.ReactNode;
  variant?: TextInputVariant;
  containerStyle?: ViewStyle;
  labelStyle?: TextStyle;
  errorStyle?: TextStyle;
}

export const TextInput: React.FC<TextInputProps> = ({
  label,
  error,
  helperText,
  leftIcon,
  rightIcon,
  variant = 'outlined',
  containerStyle,
  labelStyle,
  errorStyle,
  onFocus,
  onBlur,
  editable = true,
  ...rest
}) => {
  const { theme } = useTheme();
  const [focused, setFocused] = useState(false);

  const getContainerStyles = (): ViewStyle => {
    const base: ViewStyle = {
      flexDirection: 'row',
      alignItems: 'center',
      borderRadius: theme.borderRadius.md,
      paddingHorizontal: theme.spacing.md,
      backgroundColor: theme.colors.inputBackground,
    };

    if (variant === 'filled') {
      return {
        ...base,
        backgroundColor: theme.colors.surfaceVariant,
        borderBottomWidth: 2,
        borderBottomColor: focused
          ? theme.colors.inputFocus
          : error
            ? theme.colors.inputError
            : theme.colors.border,
      };
    }

    if (variant === 'underlined') {
      return {
        ...base,
        backgroundColor: 'transparent',
        paddingHorizontal: 0,
        borderBottomWidth: 2,
        borderBottomColor: focused
          ? theme.colors.inputFocus
          : error
            ? theme.colors.inputError
            : theme.colors.border,
      };
    }

    // outlined
    return {
      ...base,
      borderWidth: 1.5,
      borderColor: focused
        ? theme.colors.inputFocus
        : error
          ? theme.colors.inputError
          : theme.colors.inputBorder,
    };
  };

  return (
    <View style={[containerStyle]}>
      {label && (
        <Text
          style={[
            theme.typography.body2,
            { color: theme.colors.textSecondary, marginBottom: theme.spacing.xs },
            labelStyle,
          ]}
        >
          {label}
        </Text>
      )}
      <View style={getContainerStyles()}>
        {leftIcon && <View style={{ marginRight: theme.spacing.sm }}>{leftIcon}</View>}
        <RNTextInput
          {...rest}
          editable={editable}
          style={[
            theme.typography.body1,
            {
              flex: 1,
              paddingVertical: theme.spacing.md,
              color: editable ? theme.colors.text : theme.colors.textDisabled,
            },
          ]}
          placeholderTextColor={theme.colors.placeholder}
          onFocus={(e) => {
            setFocused(true);
            onFocus?.(e);
          }}
          onBlur={(e) => {
            setFocused(false);
            onBlur?.(e);
          }}
        />
        {rightIcon && <View style={{ marginLeft: theme.spacing.sm }}>{rightIcon}</View>}
      </View>
      {error ? (
        <Text
          style={[
            theme.typography.caption,
            { color: theme.colors.error, marginTop: theme.spacing.xs },
            errorStyle,
          ]}
        >
          {error}
        </Text>
      ) : helperText ? (
        <Text
          style={[
            theme.typography.caption,
            { color: theme.colors.textSecondary, marginTop: theme.spacing.xs },
            errorStyle,
          ]}
        >
          {helperText}
        </Text>
      ) : null}
    </View>
  );
};
