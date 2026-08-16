import React from 'react';
import {
  ScrollView,
  ViewStyle,
  StyleProp,
  ScrollViewProps,
  StyleSheet,
  RefreshControl,
} from 'react-native';
import { useTheme } from '../../theme';

interface ScrollViewWrapperProps extends Omit<ScrollViewProps, 'style'> {
  children: React.ReactNode;
  style?: StyleProp<ViewStyle>;
  contentContainerStyle?: StyleProp<ViewStyle>;
  onRefresh?: () => void;
  refreshing?: boolean;
  enableRefresh?: boolean;
  shouldDismissKeyboardOnScroll?: boolean;
}

export const ScrollViewWrapper: React.FC<ScrollViewWrapperProps> = ({
  children,
  style,
  contentContainerStyle,
  onRefresh,
  refreshing = false,
  enableRefresh = false,
  shouldDismissKeyboardOnScroll = true,
  ...rest
}) => {
  const { theme } = useTheme();

  return (
    <ScrollView
      {...rest}
      style={[styles.container, { backgroundColor: theme.colors.background }, style]}
      contentContainerStyle={[styles.content, contentContainerStyle]}
      keyboardShouldPersistTaps="handled"
      keyboardDismissMode={
        shouldDismissKeyboardOnScroll ? 'on-drag' : 'none'
      }
      showsVerticalScrollIndicator={false}
      refreshControl={
        enableRefresh ? (
          <RefreshControl
            refreshing={refreshing}
            onRefresh={onRefresh}
            colors={[theme.colors.primary]}
            tintColor={theme.colors.primary}
            titleColor={theme.colors.textSecondary}
          />
        ) : undefined
      }
    >
      {children}
    </ScrollView>
  );
};

const styles = StyleSheet.create({
  container: {
    flex: 1,
  },
  content: {
    flexGrow: 1,
    padding: 16,
    paddingBottom: 40,
  },
});
