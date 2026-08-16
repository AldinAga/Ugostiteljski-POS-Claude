import React, { useState } from 'react';
import {
  View,
  Text,
  TouchableOpacity,
  FlatList,
  Modal,
  Pressable,
  ViewStyle,
} from 'react-native';
import { useTheme } from '../../theme';

export interface SelectOption<T extends string | number = string> {
  label: string;
  value: T;
  disabled?: boolean;
  icon?: React.ReactNode;
}

interface SelectProps<T extends string | number> {
  value: T | null;
  onChange: (value: T) => void;
  options: SelectOption<T>[];
  placeholder?: string;
  label?: string;
  error?: string;
  disabled?: boolean;
  containerStyle?: ViewStyle;
}

export const Select = <T extends string | number>({
  value,
  onChange,
  options,
  placeholder = 'Select an option',
  label,
  error,
  disabled = false,
  containerStyle,
}: SelectProps<T>): React.ReactElement => {
  const { theme } = useTheme();
  const [open, setOpen] = useState(false);

  const selectedOption = options.find((option) => option.value === value);

  return (
    <View style={containerStyle}>
      {label && (
        <Text
          style={[
            theme.typography.body2,
            { color: theme.colors.textSecondary, marginBottom: theme.spacing.xs },
          ]}
        >
          {label}
        </Text>
      )}
      <TouchableOpacity
        disabled={disabled}
        activeOpacity={0.7}
        onPress={() => setOpen(true)}
        style={{
          flexDirection: 'row',
          alignItems: 'center',
          justifyContent: 'space-between',
          backgroundColor: theme.colors.inputBackground,
          borderWidth: 1.5,
          borderColor: error ? theme.colors.error : theme.colors.inputBorder,
          borderRadius: theme.borderRadius.md,
          paddingHorizontal: theme.spacing.md,
          paddingVertical: theme.spacing.md,
          opacity: disabled ? theme.opacity.disabled : 1,
        }}
      >
        <Text
          style={[
            theme.typography.body1,
            {
              color: selectedOption ? theme.colors.text : theme.colors.placeholder,
            },
          ]}
        >
          {selectedOption ? selectedOption.label : placeholder}
        </Text>
        <Text style={{ color: theme.colors.textSecondary }}>▼</Text>
      </TouchableOpacity>
      {error && (
        <Text
          style={[
            theme.typography.caption,
            { color: theme.colors.error, marginTop: theme.spacing.xs },
          ]}
        >
          {error}
        </Text>
      )}

      <Modal
        visible={open}
        transparent
        animationType="fade"
        onRequestClose={() => setOpen(false)}
      >
        <Pressable
          style={{
            flex: 1,
            backgroundColor: theme.colors.overlay,
            justifyContent: 'center',
            padding: theme.spacing.lg,
          }}
          onPress={() => setOpen(false)}
        >
          <Pressable
            style={{
              backgroundColor: theme.colors.surface,
              borderRadius: theme.borderRadius.lg,
              paddingVertical: theme.spacing.sm,
              maxHeight: '60%',
            }}
            onPress={(e) => e.stopPropagation()}
          >
            <FlatList
              data={options}
              keyExtractor={(item) => String(item.value)}
              renderItem={({ item }) => {
                const isSelected = item.value === value;
                const itemDisabled = item.disabled || disabled;
                return (
                  <TouchableOpacity
                    disabled={itemDisabled}
                    activeOpacity={0.7}
                    onPress={() => {
                      onChange(item.value);
                      setOpen(false);
                    }}
                    style={{
                      flexDirection: 'row',
                      alignItems: 'center',
                      justifyContent: 'space-between',
                      paddingVertical: theme.spacing.md,
                      paddingHorizontal: theme.spacing.lg,
                      backgroundColor: isSelected
                        ? theme.colors.surfaceVariant
                        : 'transparent',
                      opacity: itemDisabled ? theme.opacity.disabled : 1,
                    }}
                  >
                    <Text
                      style={[
                        theme.typography.body1,
                        {
                          color: isSelected
                            ? theme.colors.primary
                            : theme.colors.text,
                        },
                      ]}
                    >
                      {item.label}
                    </Text>
                    {isSelected && (
                      <Text style={{ color: theme.colors.primary }}>✓</Text>
                    )}
                  </TouchableOpacity>
                );
              }}
            />
          </Pressable>
        </Pressable>
      </Modal>
    </View>
  );
};
