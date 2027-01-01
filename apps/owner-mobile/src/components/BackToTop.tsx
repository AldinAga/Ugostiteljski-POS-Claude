import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
  AccessibilityInfo,
  NativeScrollEvent,
  NativeSyntheticEvent,
  Platform,
  Pressable,
  StyleSheet,
} from 'react-native';
import { Ionicons } from '@expo/vector-icons';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { useTheme } from '../stores/ThemeContext';
import { shouldShowBackToTop } from '../utils/backToTop';

/** FlatList exposes scrollToOffset, ScrollView exposes scrollTo; the hook drives either. */
interface Scrollable {
  scrollToOffset?: (params: { offset: number; animated?: boolean }) => void;
  scrollTo?: (params: { x?: number; y?: number; animated?: boolean }) => void;
}

/**
 * Wire a list or scroll view to a "back to top" button that lives inside the
 * same screen container, so it scrolls the list the user is looking at and not
 * the page. Spread `scrollProps` on the list and render `button` next to it.
 */
export function useBackToTop() {
  const ref = useRef<Scrollable | null>(null);
  const [visible, setVisible] = useState(false);
  const [reduceMotion, setReduceMotion] = useState(false);

  useEffect(() => {
    // Native reads the OS setting; on web the same switch is a media query.
    void AccessibilityInfo.isReduceMotionEnabled().then(setReduceMotion);
    const sub = AccessibilityInfo.addEventListener('reduceMotionChanged', setReduceMotion);
    return () => sub.remove();
  }, []);

  const onScroll = useCallback((event: NativeSyntheticEvent<NativeScrollEvent>) => {
    const { contentOffset, layoutMeasurement } = event.nativeEvent;
    const next = shouldShowBackToTop(contentOffset.y, layoutMeasurement.height);
    // Only state changes re-render; scroll events fire many times per second.
    setVisible((prev) => (prev === next ? prev : next));
  }, []);

  const scrollToTop = useCallback(() => {
    const animated = !reduceMotion;
    ref.current?.scrollToOffset?.({ offset: 0, animated });
    ref.current?.scrollTo?.({ y: 0, animated });
  }, [reduceMotion]);

  return {
    // `never` lets one ref fit both FlatList and ScrollView without a per-screen cast.
    scrollProps: { ref: ref as React.RefObject<never>, onScroll, scrollEventThrottle: 100 },
    button: <BackToTopButton visible={visible} onPress={scrollToTop} />,
  };
}

function BackToTopButton({ visible, onPress }: { visible: boolean; onPress: () => void }) {
  const { theme } = useTheme();
  const insets = useSafeAreaInsets();
  const [focused, setFocused] = useState(false);

  if (!visible) return null;

  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel="Nazad na vrh"
      onPress={onPress}
      onFocus={() => setFocused(true)}
      onBlur={() => setFocused(false)}
      hitSlop={8}
      style={[
        styles.button,
        {
          right: 16 + insets.right,
          bottom: 16 + insets.bottom,
          backgroundColor: theme.colors.primary,
          shadowColor: theme.colors.shadow,
          borderColor: focused ? theme.colors.text : theme.colors.inputBorder,
          borderWidth: focused ? 3 : 1,
        },
        Platform.OS === 'web' ? ({ cursor: 'pointer' } as object) : null,
      ]}
    >
      <Ionicons name="arrow-up" size={22} color={theme.colors.onPrimary} />
    </Pressable>
  );
}

const styles = StyleSheet.create({
  button: {
    position: 'absolute',
    width: 48,
    height: 48,
    borderRadius: 24,
    alignItems: 'center',
    justifyContent: 'center',
    elevation: 4,
    shadowOpacity: 0.2,
    shadowRadius: 6,
    shadowOffset: { width: 0, height: 2 },
  },
});
