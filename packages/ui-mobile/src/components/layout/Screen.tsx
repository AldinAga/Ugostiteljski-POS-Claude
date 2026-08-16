import React from 'react';
import {
  View,
  ViewStyle,
  StyleProp,
  Platform,
  StatusBar,
  StyleSheet,
} from 'react-native';
import { Edge } from 'react-native-safe-area-context';
import { useTheme } from '../../theme';
import { SafeAreaWrapper } from './SafeAreaWrapper';
import { KeyboardAvoidingViewWrapper } from './KeyboardAvoidingViewWrapper';
import { Header } from '../base/Header';

interface ScreenProps {
  children: React.ReactNode;
  title?: string;
  subtitle?: string;
  headerRight?: React.ReactNode;
  headerLeft?: React.ReactNode;
  showHeader?: boolean;
  showBack?: boolean;
  onBack?: () => void;
  edges?: Edge[];
  avoidKeyboard?: boolean;
  keyboardVerticalOffset?: number;
  scrollable?: boolean;
  style?: StyleProp<ViewStyle>;
  contentStyle?: StyleProp<ViewStyle>;
  safeAreaBackgroundColor?: string;
  statusBarStyle?: 'light-content' | 'dark-content';
}

export const Screen: React.FC<ScreenProps> = ({
  children,
  title,
  subtitle,
  headerRight,
  headerLeft,
  showHeader = false,
  showBack = false,
  onBack,
  edges = ['top', 'bottom'],
  avoidKeyboard = true,
  keyboardVerticalOffset,
  scrollable = false,
  style,
  contentStyle,
  safeAreaBackgroundColor,
  statusBarStyle,
}) => {
  const { theme, isDark } = useTheme();

  const bg = safeAreaBackgroundColor || theme.colors.background;

  React.useEffect(() => {
    if (statusBarStyle) {
      StatusBar.setBarStyle(statusBarStyle, true);
    }
  }, [statusBarStyle]);

  const content = (
    <View style={[styles.content, contentStyle]}>
      {children}
    </View>
  );

  const screenContent = scrollable ? (
    <ScrollViewWrapper style={style}>{content}</ScrollViewWrapper>
  ) : (
    content
  );

  return (
    <View style={{ flex: 1, backgroundColor: bg }}>
      <StatusBar
        barStyle={statusBarStyle || (isDark ? 'light-content' : 'dark-content')}
        translucent={false}
      />
      <SafeAreaWrapper edges={edges} style={{ flex: 1, backgroundColor: bg }}>
        {showHeader && (
          <Header
            title={title}
            subtitle={subtitle}
            rightComponent={headerRight}
            leftComponent={headerLeft}
            showBack={showBack}
            onBack={onBack}
          />
        )}
        {avoidKeyboard ? (
          <KeyboardAvoidingViewWrapper
            style={{ flex: 1 }}
            keyboardVerticalOffset={
              keyboardVerticalOffset ?? (Platform.OS === 'ios' ? 0 : 0)
            }
          >
            {screenContent}
          </KeyboardAvoidingViewWrapper>
        ) : (
          screenContent
        )}
      </SafeAreaWrapper>
    </View>
  );
};

import { ScrollViewWrapper } from './ScrollViewWrapper';

const styles = StyleSheet.create({
  content: {
    flex: 1,
  },
});
