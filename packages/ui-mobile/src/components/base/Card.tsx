import React from 'react';
import {
  View,
  Text,
  ViewStyle,
  StyleProp,
  StyleSheet,
  Pressable,
} from 'react-native';
import { useTheme } from '../../theme';
import { Theme } from '../../theme/theme';

interface CardProps {
  children: React.ReactNode;
  title?: string;
  subtitle?: string;
  onPress?: () => void;
  variant?: 'elevated' | 'outlined' | 'filled';
  style?: StyleProp<ViewStyle>;
  contentStyle?: StyleProp<ViewStyle>;
  headerStyle?: StyleProp<ViewStyle>;
  footer?: React.ReactNode;
  padding?: 'none' | 'sm' | 'md' | 'lg';
}

const getPadding = (theme: Theme, padding: CardProps['padding']): number => {
  switch (padding) {
    case 'none':
      return 0;
    case 'sm':
      return theme.spacing.sm;
    case 'lg':
      return theme.spacing.lg;
    case 'md':
    default:
      return theme.spacing.md;
  }
};

export const Card: React.FC<CardProps> = ({
  children,
  title,
  subtitle,
  onPress,
  variant = 'elevated',
  style,
  contentStyle,
  headerStyle,
  footer,
  padding = 'md',
}) => {
  const { theme } = useTheme();

  const variantStyle: StyleProp<ViewStyle> =
    variant === 'outlined'
      ? { borderWidth: 1, borderColor: theme.colors.border }
      : variant === 'filled'
        ? { backgroundColor: theme.colors.surfaceVariant }
        : theme.shadows.sm;

  const Container: React.ElementType = onPress ? Pressable : View;

  return (
    <Container
      onPress={onPress}
      style={[
        styles.card,
        {
          backgroundColor: theme.colors.surface,
          borderRadius: theme.borderRadius.lg,
        },
        variantStyle,
        style,
      ]}
    >
      {(title || subtitle) && (
        <View
          style={[
            styles.header,
            {
              paddingHorizontal: getPadding(theme, padding),
              paddingTop: getPadding(theme, padding),
              paddingBottom: subtitle ? theme.spacing.xs : getPadding(theme, padding),
            },
            headerStyle,
          ]}
        >
          {title && (
            <Text style={[theme.typography.h5, { color: theme.colors.text }]}>
              {title}
            </Text>
          )}
          {subtitle && (
            <Text
              style={[
                theme.typography.caption,
                { color: theme.colors.textSecondary, marginTop: theme.spacing.xs },
              ]}
            >
              {subtitle}
            </Text>
          )}
        </View>
      )}
      <View
        style={[
          { padding: getPadding(theme, padding) },
          (title || subtitle) ? { paddingTop: theme.spacing.sm } : undefined,
          contentStyle,
        ]}
      >
        {children}
      </View>
      {footer && (
        <View
          style={[
            styles.footer,
            {
              padding: getPadding(theme, padding),
              borderTopWidth: 1,
              borderTopColor: theme.colors.border,
            },
          ]}
        >
          {footer}
        </View>
      )}
    </Container>
  );
};

const styles = StyleSheet.create({
  card: {
    overflow: 'hidden',
  },
  header: {
    flexDirection: 'column',
  },
  footer: {
    flexDirection: 'row',
    alignItems: 'center',
  },
});
