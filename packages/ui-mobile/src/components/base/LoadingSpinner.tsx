import React from 'react';
import {
  View,
  ActivityIndicator,
  Text,
  ViewStyle,
  StyleProp,
  StyleSheet,
} from 'react-native';
import { useTheme } from '../../theme';

export type SpinnerSize = 'small' | 'medium' | 'large';

interface LoadingSpinnerProps {
  size?: SpinnerSize;
  color?: string;
  message?: string;
  fullScreen?: boolean;
  style?: StyleProp<ViewStyle>;
}

const getSizeValue = (size: SpinnerSize): number | 'small' | 'large' => {
  switch (size) {
    case 'small':
      return 'small';
    case 'large':
      return 'large';
    case 'medium':
    default:
      return 28;
  }
};

export const LoadingSpinner: React.FC<LoadingSpinnerProps> = ({
  size = 'medium',
  color,
  message,
  fullScreen = false,
  style,
}) => {
  const { theme } = useTheme();

  if (fullScreen) {
    return (
      <View style={[styles.fullScreen, { backgroundColor: theme.colors.background }, style]}>
        <ActivityIndicator
          size={getSizeValue(size)}
          color={color || theme.colors.primary}
        />
        {message && (
          <Text
            style={[
              theme.typography.body2,
              { color: theme.colors.textSecondary, marginTop: theme.spacing.md },
            ]}
          >
            {message}
          </Text>
        )}
      </View>
    );
  }

  return (
    <View style={[styles.container, style]}>
      <ActivityIndicator
        size={getSizeValue(size)}
        color={color || theme.colors.primary}
      />
      {message && (
        <Text
          style={[
            theme.typography.body2,
            { color: theme.colors.textSecondary, marginLeft: theme.spacing.sm },
          ]}
        >
          {message}
        </Text>
      )}
    </View>
  );
};

const styles = StyleSheet.create({
  container: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
  },
  fullScreen: {
    flex: 1,
    alignItems: 'center',
    justifyContent: 'center',
  },
});
