import React from 'react';
import {
  TouchableOpacity,
  Text,
  StyleSheet,
  ActivityIndicator,
  ViewStyle,
  TextStyle,
  Pressable,
} from 'react-native';
import { useTheme } from '../../theme';
import { Theme } from '../../theme/theme';

export type ButtonVariant = 'primary' | 'secondary' | 'outline' | 'ghost' | 'danger';
export type ButtonSize = 'sm' | 'md' | 'lg';

interface ButtonProps {
  title: string;
  onPress: () => void;
  variant?: ButtonVariant;
  size?: ButtonSize;
  disabled?: boolean;
  loading?: boolean;
  fullWidth?: boolean;
  icon?: React.ReactNode;
  style?: ViewStyle;
  textStyle?: TextStyle;
  testID?: string;
}

const getButtonStyles = (
  theme: Theme,
  variant: ButtonVariant,
  size: ButtonSize,
  disabled: boolean,
  fullWidth: boolean
): ViewStyle => {
  const sizeStyles: Record<ButtonSize, ViewStyle> = {
    sm: {
      paddingVertical: theme.spacing.sm,
      paddingHorizontal: theme.spacing.md,
    },
    md: {
      paddingVertical: theme.spacing.md,
      paddingHorizontal: theme.spacing.lg,
    },
    lg: {
      paddingVertical: 18,
      paddingHorizontal: theme.spacing.xl,
    },
  };

  const variantStyles: Record<ButtonVariant, ViewStyle> = {
    primary: {
      backgroundColor: disabled
        ? theme.colors.primaryLight
        : theme.colors.primary,
      borderWidth: 0,
    },
    secondary: {
      backgroundColor: disabled
        ? theme.colors.secondaryLight
        : theme.colors.secondary,
      borderWidth: 0,
    },
    outline: {
      backgroundColor: 'transparent',
      borderWidth: 2,
      borderColor: disabled
        ? theme.colors.textDisabled
        : theme.colors.primary,
    },
    ghost: {
      backgroundColor: 'transparent',
      borderWidth: 0,
    },
    danger: {
      backgroundColor: disabled
        ? theme.colors.errorLight
        : theme.colors.error,
      borderWidth: 0,
    },
  };

  return {
    borderRadius: theme.borderRadius.md,
    opacity: disabled ? theme.opacity.disabled : 1,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    width: fullWidth ? '100%' : undefined,
    ...sizeStyles[size],
    ...variantStyles[variant],
  };
};

const getTextColor = (
  theme: Theme,
  variant: ButtonVariant,
  disabled: boolean
): string => {
  if (variant === 'outline') {
    return disabled ? theme.colors.textDisabled : theme.colors.primary;
  }
  if (variant === 'ghost') {
    return disabled ? theme.colors.textDisabled : theme.colors.text;
  }
  return theme.colors.white;
};

export const Button: React.FC<ButtonProps> = ({
  title,
  onPress,
  variant = 'primary',
  size = 'md',
  disabled = false,
  loading = false,
  fullWidth = false,
  icon,
  style,
  textStyle,
  testID,
}) => {
  const { theme } = useTheme();
  const textColor = getTextColor(theme, variant, disabled);

  return (
    <Pressable
      testID={testID}
      style={({ pressed }) => [
        getButtonStyles(theme, variant, size, disabled, fullWidth),
        style,
        pressed && !disabled && { opacity: theme.opacity.pressed },
      ]}
      onPress={onPress}
      disabled={disabled || loading}
    >
      {loading ? (
        <ActivityIndicator color={textColor} size="small" />
      ) : (
        <>
          {icon && <>{icon}</>}
          <Text
            style={[
              theme.typography.button,
              { color: textColor },
              icon ? { marginLeft: theme.spacing.sm } : undefined,
              textStyle,
            ]}
          >
            {title}
          </Text>
        </>
      )}
    </Pressable>
  );
};
