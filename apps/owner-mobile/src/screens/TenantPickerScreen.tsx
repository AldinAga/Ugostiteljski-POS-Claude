import React, { useState } from 'react';
import { Text, StyleSheet, Pressable, FlatList, ActivityIndicator } from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import { Ionicons } from '@expo/vector-icons';
import type { NativeStackScreenProps } from '@react-navigation/native-stack';
import { useTheme } from '../stores/ThemeContext';
import { useAuth } from '../stores/AuthContext';
import { AuthStackParamList } from '../types';
import { useBackToTop } from '../components/BackToTop';

type Props = NativeStackScreenProps<AuthStackParamList, 'TenantPicker'>;

/** Shown only when one email+password opens more than one tenant. */
export function TenantPickerScreen({ route, navigation }: Props) {
  const { theme } = useTheme();
  const { loginToTenant, cancelTenantPick } = useAuth();
  const { scrollProps, button } = useBackToTop();
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const choose = async (tenantId: string) => {
    setBusy(tenantId);
    setError(null);
    try {
      await loginToTenant(tenantId);
    } catch {
      // The held credentials are dropped after any attempt, so a retry has to
      // go back through the login form rather than silently reuse them.
      setError('Prijava nije uspela. Vratite se i pokušajte ponovo.');
      setBusy(null);
    }
  };

  const goBack = () => {
    cancelTenantPick();
    navigation.goBack();
  };

  return (
    <SafeAreaView style={[styles.container, { backgroundColor: theme.colors.background }]}>
      <Text accessibilityRole="header" style={[styles.title, { color: theme.colors.text }]}>
        Izaberite objekat
      </Text>
      <Text style={[styles.subtitle, { color: theme.colors.textSecondary }]}>
        Vaš nalog postoji u više objekata. Izaberite u koji se prijavljujete.
      </Text>
      {error ? (
        <Text
          accessibilityLiveRegion="polite"
          style={[styles.error, { color: theme.colors.error }]}
        >
          {error}
        </Text>
      ) : null}
      <FlatList
        {...scrollProps}
        data={route.params.tenants}
        keyExtractor={(t) => t.tenantId}
        contentContainerStyle={styles.list}
        renderItem={({ item }) => {
          const isBusy = busy === item.tenantId;
          return (
            <Pressable
              style={({ pressed }) => [
                styles.row,
                {
                  backgroundColor: theme.colors.surface,
                  borderColor: isBusy ? theme.colors.accentText : theme.colors.border,
                  opacity: busy !== null && !isBusy ? 0.5 : pressed ? 0.85 : 1,
                },
              ]}
              onPress={() => void choose(item.tenantId)}
              disabled={busy !== null}
              accessibilityRole="button"
              accessibilityLabel={`Prijava u ${item.tenantName}`}
              accessibilityState={{ disabled: busy !== null, busy: isBusy }}
            >
              <Ionicons name="storefront-outline" size={22} color={theme.colors.accentText} />
              <Text style={[styles.rowText, { color: theme.colors.text }]} numberOfLines={2}>
                {item.tenantName}
              </Text>
              {isBusy ? (
                <ActivityIndicator color={theme.colors.accentText} />
              ) : (
                <Ionicons name="chevron-forward" size={20} color={theme.colors.textSecondary} />
              )}
            </Pressable>
          );
        }}
      />
      <Pressable
        onPress={goBack}
        disabled={busy !== null}
        accessibilityRole="button"
        accessibilityLabel="Nazad na prijavu"
        hitSlop={8}
        style={styles.back}
      >
        <Text style={[styles.backText, { color: theme.colors.accentText }]}>Nazad</Text>
      </Pressable>
      {button}
    </SafeAreaView>
  );
}

const styles = StyleSheet.create({
  container: { flex: 1, paddingHorizontal: 24, paddingTop: 32 },
  title: { fontSize: 28, fontWeight: '700', letterSpacing: -0.3 },
  subtitle: { fontSize: 15, lineHeight: 21, marginTop: 8, marginBottom: 20 },
  error: { fontSize: 14, marginBottom: 12 },
  list: { gap: 12, paddingBottom: 16 },
  row: {
    minHeight: 60,
    borderWidth: 1,
    borderRadius: 14,
    paddingHorizontal: 16,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 12,
  },
  rowText: { flex: 1, fontSize: 16, fontWeight: '600' },
  back: { alignItems: 'center', justifyContent: 'center', minHeight: 48, marginBottom: 8 },
  backText: { fontSize: 16, fontWeight: '600' },
});
