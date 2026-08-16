import React from 'react';
import { View, Text, Pressable, ViewStyle, StyleProp, StatusBar } from 'react-native';
import { useTheme } from '../../theme';
import { SafeAreaView } from 'react-native-safe-area-context';
import { Theme } from '../../theme/theme';

interface HeaderProps {
  title?: string;
  subtitle?: string;
  leftComponent?: React.ReactNode;
  rightComponent?: React.ReactNode;
  onBack?: () => void;
  showBack?: boolean;
  transparent?: boolean;
  style?: StyleProp<ViewStyle>;
}

export const Header: React.FC<HeaderProps> = ({
  title,
  subtitle,
  leftComponent,
  rightComponent,
  onBack,
  showBack = false,
  transparent = false,
  style,
}) => {
  const { theme } = useTheme();

  const backgroundColor = transparent ? 'transparent' : theme.colors.background;

  return (
    <SafeAreaView edges={['top']} style={{ backgroundColor }}>
      <View
        style={[
          {
            flexDirection: 'row',
            alignItems: 'center',
            height: 56,
            paddingHorizontal: theme.spacing.md,
            backgroundColor,
            borderBottomWidth: transparent ? 0 : 1,
            borderBottomColor: theme.colors.border,
          },
          style,
        ]}
      >
        <View style={{ width: 48, alignItems: 'flex-start' }}>
          {showBack && (
            <Pressable
              onPress={onBack}
              hitSlop={8}
              style={{
                width: 36,
                height: 36,
                borderRadius: 18,
                backgroundColor: theme.colors.surfaceVariant,
                alignItems: 'center',
                justifyContent: 'center',
              }}
            >
              <Text style={{ color: theme.colors.text, fontSize: 18 }}>‹</Text>
            </Pressable>
          )}
          {leftComponent}
        </View>

        <View style={{ flex: 1, alignItems: 'center' }}>
          {title && (
            <Text
              style={[theme.typography.h5, { color: theme.colors.text }]}
              numberOfLines={1}
            >
              {title}
            </Text>
          )}
          {subtitle && (
            <Text
              style={[
                theme.typography.caption,
                { color: theme.colors.textSecondary },
              ]}
              numberOfLines={1}
            >
              {subtitle}
            </Text>
          )}
        </View>

        <View style={{ width: 48, alignItems: 'flex-end' }}>
          {rightComponent}
        </View>
      </View>
    </SafeAreaView>
  );
};
