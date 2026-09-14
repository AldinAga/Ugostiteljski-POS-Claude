import React from 'react';
import { View, Text, ViewStyle, StyleProp, StyleSheet } from 'react-native';
import { useTheme } from '../../theme';
import type { Theme } from '../../theme';

export type BadgeVariant =
  'primary' | 'secondary' | 'success' | 'warning' | 'error' | 'info' | 'neutral';
export type BadgeSize = 'sm' | 'md' | 'lg';

interface BadgeProps {
  label: string;
  variant?: BadgeVariant;
  size?: BadgeSize;
  icon?: React.ReactNode;
  dot?: boolean;
  style?: StyleProp<ViewStyle>;
}

const getVariantColors = (theme: Theme, variant: BadgeVariant) => {
  switch (variant) {
    case 'primary':
      return { bg: theme.colors.primary, fg: theme.colors.white };
    case 'secondary':
      return { bg: theme.colors.secondary, fg: theme.colors.white };
    case 'success':
      return { bg: theme.colors.success, fg: theme.colors.white };
    case 'warning':
      return { bg: theme.colors.warning, fg: theme.colors.white };
    case 'error':
      return { bg: theme.colors.error, fg: theme.colors.white };
    case 'info':
      return { bg: theme.colors.info, fg: theme.colors.white };
    case 'neutral':
      return { bg: theme.colors.surfaceVariant, fg: theme.colors.text };
  }
};

const getSizeStyles = (size: BadgeSize) => {
  switch (size) {
    case 'sm':
      return { paddingHorizontal: 6, paddingVertical: 2, fontSize: 10 };
    case 'lg':
      return { paddingHorizontal: 12, paddingVertical: 6, fontSize: 14 };
    case 'md':
    default:
      return { paddingHorizontal: 8, paddingVertical: 4, fontSize: 12 };
  }
};

export const Badge: React.FC<BadgeProps> = ({
  label,
  variant = 'primary',
  size = 'md',
  icon,
  dot = false,
  style,
}) => {
  const { theme } = useTheme();
  const { bg, fg } = getVariantColors(theme, variant);
  const sizeStyle = getSizeStyles(size);

  return (
    <View
      style={[
        styles.badge,
        {
          backgroundColor: bg,
          borderRadius: theme.borderRadius.full,
        },
        sizeStyle,
        style,
      ]}
    >
      {dot && <View style={[styles.dot, { backgroundColor: fg }]} />}
      {icon && <>{icon}</>}
      <Text
        style={[
          theme.typography.caption,
          {
            color: fg,
            fontSize: sizeStyle.fontSize,
            fontWeight: '600',
          },
        ]}
      >
        {label}
      </Text>
    </View>
  );
};

const styles = StyleSheet.create({
  badge: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    alignSelf: 'flex-start',
  },
  dot: {
    width: 6,
    height: 6,
    borderRadius: 3,
    marginRight: 4,
  },
});
