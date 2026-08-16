import React, {
  createContext,
  useContext,
  useState,
  useCallback,
  useMemo,
  useRef,
  useEffect,
} from 'react';
import { View, Text, Animated, Pressable, StyleSheet, StatusBar } from 'react-native';
import { useTheme } from '../../theme';

export type ToastVariant = 'success' | 'error' | 'warning' | 'info';
export type ToastPosition = 'top' | 'bottom';

interface ToastData {
  id: number;
  message: string;
  title?: string;
  variant: ToastVariant;
  duration: number;
  position: ToastPosition;
}

interface ToastContextValue {
  showToast: (options: {
    message: string;
    title?: string;
    variant?: ToastVariant;
    duration?: number;
    position?: ToastPosition;
  }) => void;
  hideToast: () => void;
}

const ToastContext = createContext<ToastContextValue | undefined>(undefined);

const getToastColors = (theme: any, variant: ToastVariant) => {
  const map = {
    success: { bg: theme.colors.success, fg: theme.colors.white },
    error: { bg: theme.colors.error, fg: theme.colors.white },
    warning: { bg: theme.colors.warning, fg: theme.colors.white },
    info: { bg: theme.colors.info, fg: theme.colors.white },
  };
  return map[variant];
};

let toastIdCounter = 0;

export const ToastProvider: React.FC<{ children: React.ReactNode }> = ({
  children,
}) => {
  const { theme } = useTheme();
  const [toast, setToast] = useState<ToastData | null>(null);
  const translateY = useRef(new Animated.Value(-100)).current;
  const opacity = useRef(new Animated.Value(0)).current;
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const hideToast = useCallback(() => {
    Animated.parallel([
      Animated.timing(translateY, {
        toValue: -100,
        duration: 200,
        useNativeDriver: true,
      }),
      Animated.timing(opacity, {
        toValue: 0,
        duration: 200,
        useNativeDriver: true,
      }),
    ]).start(() => {
      setToast(null);
    });
    if (timerRef.current) {
      clearTimeout(timerRef.current);
    }
  }, [translateY, opacity]);

  const showToast = useCallback(
    (options: {
      message: string;
      title?: string;
      variant?: ToastVariant;
      duration?: number;
      position?: ToastPosition;
    }) => {
      const { message, title, variant = 'info', duration = 3000, position = 'top' } = options;
      setToast({ id: ++toastIdCounter, message, title, variant, duration, position });

      if (timerRef.current) {
        clearTimeout(timerRef.current);
      }

      timerRef.current = setTimeout(hideToast, duration);
    },
    [hideToast]
  );

  useEffect(() => {
    if (toast) {
      translateY.setValue(-100);
      opacity.setValue(0);
      Animated.parallel([
        Animated.spring(translateY, {
          toValue: 0,
          useNativeDriver: true,
          bounciness: 8,
        }),
        Animated.timing(opacity, {
          toValue: 1,
          duration: 200,
          useNativeDriver: true,
        }),
      ]).start();
    }
  }, [toast, translateY, opacity]);

  const value = useMemo(
    () => ({ showToast, hideToast }),
    [showToast, hideToast]
  );

  return (
    <ToastContext.Provider value={value}>
      {children}
      {toast && (
        <Animated.View
          pointerEvents="none"
          style={{
            position: 'absolute',
            top: toast.position === 'top' ? 50 : undefined,
            bottom: toast.position === 'bottom' ? 50 : undefined,
            left: 16,
            right: 16,
            alignItems: 'center',
            transform: [{ translateY }],
            opacity,
            zIndex: 1000,
            elevation: 10,
          }}
        >
          <View
            style={[
              styles.toast,
              {
                backgroundColor: getToastColors(theme, toast.variant).bg,
                ...theme.shadows.lg,
              },
            ]}
          >
            {toast.title && (
              <Text
                style={[
                  theme.typography.body1,
                  { color: getToastColors(theme, toast.variant).fg, fontWeight: '600' },
                ]}
              >
                {toast.title}
              </Text>
            )}
            <Text
              style={[
                theme.typography.body2,
                { color: getToastColors(theme, toast.variant).fg },
              ]}
            >
              {toast.message}
            </Text>
          </View>
        </Animated.View>
      )}
    </ToastContext.Provider>
  );
};

export const useToast = (): ToastContextValue => {
  const context = useContext(ToastContext);
  if (!context) {
    throw new Error('useToast must be used within a ToastProvider');
  }
  return context;
};

const styles = StyleSheet.create({
  toast: {
    borderRadius: 12,
    paddingHorizontal: 16,
    paddingVertical: 12,
    minWidth: 200,
    maxWidth: 400,
    alignItems: 'center',
  },
});
