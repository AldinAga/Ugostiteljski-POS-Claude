import React, { useState } from 'react';
import { Modal, Pressable, StyleSheet, Text, View, FlatList } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { Ionicons } from '@expo/vector-icons';
import { useTheme } from '../stores/ThemeContext';
import { useLocationScope } from '../stores/LocationScopeContext';
import { useReduceMotion } from '../hooks/useReduceMotion';
import { modalAnimation } from '../utils/motion';

const ALL_LABEL = 'Sve lokacije';

/** Chip + bottom sheet. Changing it re-scopes every screen, not just this one. */
export function LocationSwitcher({ reportLocationName }: { reportLocationName?: string }) {
  const { theme } = useTheme();
  const insets = useSafeAreaInsets();
  const { scope, setScope, locations } = useLocationScope();
  const [open, setOpen] = useState(false);
  const reduceMotion = useReduceMotion();

  // A single-site tenant has nothing to switch between.
  if (locations.length < 2) return null;

  const current =
    reportLocationName ??
    (scope === 'all' ? ALL_LABEL : (locations.find((l) => l.id === scope)?.name ?? ALL_LABEL));
  const options = [{ id: 'all', name: ALL_LABEL }, ...locations];

  return (
    <>
      <Pressable
        onPress={() => setOpen(true)}
        style={({ pressed }) => [
          styles.chip,
          {
            backgroundColor: theme.colors.surface,
            borderColor: theme.colors.border,
            opacity: pressed ? 0.8 : 1,
          },
        ]}
        accessibilityRole="button"
        accessibilityLabel={`Lokacija: ${current}`}
        accessibilityHint="Otvara izbor lokacije za sve ekrane"
      >
        <Ionicons name="location-outline" size={16} color={theme.colors.accentText} />
        <Text style={[styles.chipText, { color: theme.colors.text }]} numberOfLines={1}>
          {current}
        </Text>
        <Ionicons name="chevron-down" size={16} color={theme.colors.textSecondary} />
      </Pressable>
      <Modal
        visible={open}
        transparent
        animationType={modalAnimation(reduceMotion)}
        onRequestClose={() => setOpen(false)}
      >
        <Pressable
          style={[styles.backdrop, { backgroundColor: theme.colors.scrim }]}
          onPress={() => setOpen(false)}
          accessibilityRole="button"
          accessibilityLabel="Zatvori izbor lokacije"
        />
        <View
          style={[
            styles.sheet,
            { backgroundColor: theme.colors.background, paddingBottom: 16 + insets.bottom },
          ]}
          accessibilityViewIsModal
        >
          <View style={[styles.handle, { backgroundColor: theme.colors.border }]} />
          <Text
            accessibilityRole="header"
            style={[styles.sheetTitle, { color: theme.colors.text }]}
          >
            Izaberite lokaciju
          </Text>
          {reportLocationName !== undefined && (
            <Text style={{ color: theme.colors.textSecondary }}>
              Izveštaj se prikazuje za jednu lokaciju ({reportLocationName}).
            </Text>
          )}
          <FlatList
            data={options}
            keyExtractor={(o) => o.id}
            renderItem={({ item }) => {
              const selected = item.id === scope;
              return (
                <Pressable
                  style={({ pressed }) => [
                    styles.option,
                    { borderColor: theme.colors.border, opacity: pressed ? 0.7 : 1 },
                  ]}
                  onPress={() => {
                    setScope(item.id);
                    setOpen(false);
                  }}
                  accessibilityRole="radio"
                  accessibilityState={{ selected }}
                  accessibilityLabel={item.name}
                >
                  <Text
                    style={[
                      styles.optionText,
                      { color: theme.colors.text, fontWeight: selected ? '700' : '400' },
                    ]}
                  >
                    {item.name}
                  </Text>
                  {selected ? (
                    <Ionicons name="checkmark" size={20} color={theme.colors.accentText} />
                  ) : null}
                </Pressable>
              );
            }}
          />
        </View>
      </Modal>
    </>
  );
}

const styles = StyleSheet.create({
  chip: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    borderWidth: 1,
    borderRadius: 999,
    paddingHorizontal: 14,
    minHeight: 44,
    maxWidth: 260,
    alignSelf: 'flex-start',
  },
  chipText: { fontSize: 14, fontWeight: '600', flexShrink: 1 },
  backdrop: { flex: 1 },
  sheet: {
    maxHeight: '60%',
    borderTopLeftRadius: 20,
    borderTopRightRadius: 20,
    paddingHorizontal: 16,
    paddingTop: 8,
    gap: 8,
  },
  handle: { alignSelf: 'center', width: 36, height: 5, borderRadius: 3, marginBottom: 4 },
  sheetTitle: { fontSize: 18, fontWeight: '700', marginBottom: 4 },
  option: {
    minHeight: 52,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  optionText: { fontSize: 16, flexShrink: 1 },
});
