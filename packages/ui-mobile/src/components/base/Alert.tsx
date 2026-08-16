import React from 'react';
import { View, Text, StyleSheet, Pressable } from 'react-native';
import { useTheme } from '../../theme';
import { Theme } from '../../theme/theme';

export type AlertVariant = 'info' | 'success' | 'warning' | 'error';

interface AlertProps {
  title?: string;
  message: string;
  variant?: AlertVariant;
  onClose?: () => void;
  actionLabel?: string;
  onAction?: () => void;
  showIcon?: boolean;
}

const getVariantStyles = (theme: Theme, variant: AlertVariant) => {
  const colorMap = {
    info: theme.colors.info,
    success: theme.colors.success,
    warning: theme.colors.warning,
    error: theme.colors.error,
  };

  const bgMap = {
    info: theme.colors.infoLight,
    success: theme.colors.successLight,
    warning: theme.colors.warningLight,
    error: theme.colors.errorLight,
  };

  const color = colorMap[variant];
  const backgroundColor = bgMap[variant];
  const icon = {
    info: 'ℹ️',
    success: '✅',
    warning: '⚠️',
    error: '❌',
  }[variant];

  return { color, backgroundColor, icon };
};

export const Alert: React.FC<AlertProps> = ({
  title,
  message,
  variant = 'info',
  onClose,
  actionLabel,
  onAction,
  showIcon = true,
}) => {
  const { theme } = useTheme();
  const { color, backgroundColor, icon } = getVariantStyles(theme, variant);

  return (
    <View
      style={[
        styles.container,
        {
          backgroundColor,
          borderLeftWidth: 4,
          borderLeftColor: color,
        },
      ]}
    >
      {showIcon && (
        <View style={styles.iconContainer}>
          <Text style={{ fontSize: 18 }}>{icon}</Text>
        </View>
      )}
      <View style={styles.content}>
        {title && (
          <Text style={[theme.typography.body1, { color, fontWeight: '600' }]}>
            {title}
          </Text>
        )}
        <Text style={[theme.typography.body2, { color: theme.colors.text }]}>
          {message}
        </Text>
        {actionLabel && (
          <Pressable onPress={onAction} style={{ marginTop: theme.spacing.sm }}>
            <Text style={[theme.typography.body2, { color, fontWeight: '600' }]}>
              {actionLabel}
            </Text>
          </Pressable>
        )}
      </View>
      {onClose && (
        <Pressable onPress={onClose} hitSlop={8} style={styles.closeButton}>
          <Text style={{ color: theme.colors.textSecondary }}>✕</Text>
        </Pressable>
      )}
    </View>
  );
};

const styles = StyleSheet.create({
  container: {
    flexDirection: 'row',
    alignItems: 'flex-start',
    padding: 16,
    borderRadius: 8,
  },
  iconContainer: {
    marginRight: 12,
    paddingTop: 1,
  },
  content: {
    flex: 1,
  },
  closeButton: {
    marginLeft: 8,
  },
});
