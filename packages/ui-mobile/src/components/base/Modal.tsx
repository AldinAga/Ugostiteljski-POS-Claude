import React from 'react';
import {
  Modal as RNModal,
  View,
  Text,
  Pressable,
  ViewStyle,
  StyleProp,
  ScrollView,
  StyleSheet,
} from 'react-native';
import { useTheme } from '../../theme';
import { SafeAreaView } from 'react-native-safe-area-context';
import { Button } from './Button';

export type ModalSize = 'small' | 'medium' | 'large' | 'full';

interface ModalProps {
  visible: boolean;
  onClose: () => void;
  title?: string;
  children: React.ReactNode;
  size?: ModalSize;
  showCloseButton?: boolean;
  footer?: React.ReactNode;
  footerActions?: {
    cancelText?: string;
    confirmText?: string;
    onCancel?: () => void;
    onConfirm?: () => void;
    confirmLoading?: boolean;
    cancelLoading?: boolean;
  };
  dismissable?: boolean;
  style?: StyleProp<ViewStyle>;
}

const getWidth = (size: ModalSize, isFullscreen: boolean): `${number}%` => {
  if (isFullscreen || size === 'full') return '100%';
  switch (size) {
    case 'small':
      return '60%';
    case 'medium':
      return '80%';
    case 'large':
    default:
      return '90%';
  }
};

export const Modal: React.FC<ModalProps> = ({
  visible,
  onClose,
  title,
  children,
  size = 'medium',
  showCloseButton = true,
  footer,
  footerActions,
  dismissable = true,
  style,
}) => {
  const { theme } = useTheme();

  return (
    <RNModal
      visible={visible}
      transparent
      animationType="fade"
      onRequestClose={onClose}
    >
      <SafeAreaView
        style={{ flex: 1, justifyContent: 'center', alignItems: 'center' }}
      >
        <Pressable
          style={{
            ...StyleSheet.absoluteFillObject,
            backgroundColor: theme.colors.overlay,
          }}
          onPress={dismissable ? onClose : undefined}
        />
        <View
          style={[
            {
              width: getWidth(size, false),
              maxHeight: '85%',
              backgroundColor: theme.colors.surface,
              borderRadius: theme.borderRadius.lg,
              padding: theme.spacing.lg,
            },
            theme.shadows.lg,
            size === 'full'
              ? {
                  width: '100%',
                  height: '100%',
                  borderRadius: 0,
                }
              : null,
            style,
          ]}
        >
          {(title || showCloseButton) && (
            <View
              style={{
                flexDirection: 'row',
                alignItems: 'center',
                justifyContent: 'space-between',
                marginBottom: theme.spacing.md,
              }}
            >
              {title ? (
                <Text style={[theme.typography.h4, { color: theme.colors.text }]}>
                  {title}
                </Text>
              ) : (
                <View />
              )}
              {showCloseButton && (
                <Pressable
                  onPress={onClose}
                  hitSlop={8}
                  style={{
                    width: 32,
                    height: 32,
                    borderRadius: 16,
                    backgroundColor: theme.colors.surfaceVariant,
                    alignItems: 'center',
                    justifyContent: 'center',
                  }}
                >
                  <Text style={{ color: theme.colors.textSecondary, fontSize: 16 }}>
                    ✕
                  </Text>
                </Pressable>
              )}
            </View>
          )}
          <ScrollView
            contentContainerStyle={{ flexGrow: 1 }}
            showsVerticalScrollIndicator={false}
          >
            {children}
          </ScrollView>
          {(footer || footerActions) && (
            <View
              style={{
                flexDirection: 'row',
                justifyContent: 'flex-end',
                gap: theme.spacing.sm,
                marginTop: theme.spacing.lg,
                paddingTop: theme.spacing.md,
                borderTopWidth: 1,
                borderTopColor: theme.colors.border,
              }}
            >
              {footer ? (
                footer
              ) : (
                <>
                  {footerActions?.cancelText && (
                    <Button
                      title={footerActions.cancelText}
                      onPress={footerActions.onCancel || onClose}
                      variant="ghost"
                      loading={footerActions.cancelLoading}
                    />
                  )}
                  {footerActions?.confirmText && (
                    <Button
                      title={footerActions.confirmText}
                      onPress={footerActions.onConfirm || onClose}
                      loading={footerActions.confirmLoading}
                    />
                  )}
                </>
              )}
            </View>
          )}
        </View>
      </SafeAreaView>
    </RNModal>
  );
};
