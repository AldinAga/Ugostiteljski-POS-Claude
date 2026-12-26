import React from 'react';
import { ScrollView, Text, TouchableOpacity, StyleSheet } from 'react-native';
import { useTheme } from '../stores/ThemeContext';
import { MIN_TOUCH_TARGET } from '../utils/contrast';

export interface ChipOption<T extends string> {
  value: T;
  label: string;
}

interface FilterChipsProps<T extends string> {
  /** Announced as the group's purpose, e.g. "Filter po ozbiljnosti". */
  groupLabel: string;
  options: Array<ChipOption<T>>;
  selected: T;
  onSelect: (value: T) => void;
}

/**
 * Horizontal single-select filter row.
 *
 * Each chip is a real button with an explicit accessibilityLabel and a
 * `selected` accessibilityState, so the current choice is announced rather
 * than communicated only by background colour.
 */
export function FilterChips<T extends string>({
  groupLabel,
  options,
  selected,
  onSelect,
}: FilterChipsProps<T>) {
  const { theme } = useTheme();

  return (
    <ScrollView
      horizontal
      showsHorizontalScrollIndicator={false}
      contentContainerStyle={styles.row}
      accessibilityRole="tablist"
      accessibilityLabel={groupLabel}
    >
      {options.map((option) => {
        const isSelected = option.value === selected;
        return (
          <TouchableOpacity
            key={option.value}
            style={[
              styles.chip,
              {
                backgroundColor: isSelected ? theme.colors.primary : theme.colors.surface,
                borderColor: isSelected ? theme.colors.primary : theme.colors.inputBorder, // 3:1 outline (WCAG 1.4.11); border is decorative
              },
            ]}
            onPress={() => onSelect(option.value)}
            accessibilityRole="tab"
            accessibilityState={{ selected: isSelected }}
            accessibilityLabel={`${groupLabel}: ${option.label}`}
          >
            <Text
              style={[
                styles.chipText,
                { color: isSelected ? theme.colors.onPrimary : theme.colors.text },
              ]}
            >
              {option.label}
            </Text>
          </TouchableOpacity>
        );
      })}
    </ScrollView>
  );
}

const styles = StyleSheet.create({
  row: {
    paddingHorizontal: 16,
    gap: 8,
    paddingVertical: 4,
  },
  chip: {
    paddingHorizontal: 14,
    minHeight: MIN_TOUCH_TARGET,
    justifyContent: 'center',
    borderRadius: 18,
    borderWidth: 1,
  },
  chipText: {
    fontSize: 13,
    fontWeight: '600',
  },
});
