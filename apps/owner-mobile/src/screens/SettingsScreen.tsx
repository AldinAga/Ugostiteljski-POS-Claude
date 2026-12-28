import React from 'react';
import {
  View,
  Text,
  StyleSheet,
  TouchableOpacity,
  ScrollView,
  Pressable,
  Alert,
  Platform,
} from 'react-native';
import { useNavigation } from '@react-navigation/native';
import type { NativeStackNavigationProp } from '@react-navigation/native-stack';
import { useTheme } from '../stores/ThemeContext';
import { appVersionLabel } from '../utils/version';
import { THEME_PREFERENCES, ThemePreference } from '../utils/theme';
import { MainStackParamList } from '../types';
import { PushStatusRow } from '../components/PushStatusRow';
import { PushPrefsSection } from '../notifications/PushPrefsSection';
import { pushPrefsAvailable } from '../notifications/pushAvailability';
import { config } from '../utils/config';
import { useBackToTop } from '../components/BackToTop';

export function SettingsScreen() {
  const { theme, preference, setPreference } = useTheme();
  const navigation = useNavigation<NativeStackNavigationProp<MainStackParamList>>();
  const { scrollProps, button } = useBackToTop();

  const choose = async (next: ThemePreference) => {
    try {
      await setPreference(next);
    } catch {
      Alert.alert('Greška', 'Promena teme nije uspela');
    }
  };

  return (
    <View style={[styles.container, { backgroundColor: theme.colors.background }]}>
      <ScrollView {...scrollProps} contentContainerStyle={styles.scrollContent}>
        <View style={styles.section}>
          <Text style={[styles.sectionTitle, { color: theme.colors.textSecondary }]}>Izgled</Text>
          <View
            style={[
              styles.card,
              { backgroundColor: theme.colors.surface, borderColor: theme.colors.border },
            ]}
          >
            <View style={[styles.settingRow, styles.themeRow]}>
              <View style={styles.settingInfo}>
                <Text style={[styles.settingLabel, { color: theme.colors.text }]}>Tema</Text>
                <Text style={[styles.settingDescription, { color: theme.colors.textSecondary }]}>
                  „Sistem“ prati podešavanje telefona
                </Text>
              </View>
              <View
                style={[styles.segmented, { backgroundColor: theme.colors.background }]}
                accessibilityRole="radiogroup"
                accessibilityLabel="Tema aplikacije"
              >
                {THEME_PREFERENCES.map((option) => {
                  const selected = preference === option.value;
                  return (
                    <Pressable
                      key={option.value}
                      onPress={() => void choose(option.value)}
                      accessibilityRole="radio"
                      accessibilityLabel={`Tema: ${option.label}`}
                      accessibilityState={{ selected, checked: selected }}
                      style={({ pressed }) => [
                        styles.segment,
                        selected && { backgroundColor: theme.colors.primary },
                        pressed && styles.segmentPressed,
                      ]}
                    >
                      <Text
                        style={[
                          styles.segmentText,
                          { color: selected ? theme.colors.onPrimary : theme.colors.text },
                        ]}
                      >
                        {option.label}
                      </Text>
                    </Pressable>
                  );
                })}
              </View>
            </View>
          </View>
        </View>

        {pushPrefsAvailable(Platform.OS, config.features.push) ? (
          <View style={styles.section}>
            <Text style={[styles.sectionTitle, { color: theme.colors.textSecondary }]}>
              Obaveštenja
            </Text>
            <View
              style={[
                styles.card,
                { backgroundColor: theme.colors.surface, borderColor: theme.colors.border },
              ]}
            >
              <PushStatusRow />
              <PushPrefsSection />
            </View>
          </View>
        ) : null}

        <View style={styles.section}>
          <Text style={[styles.sectionTitle, { color: theme.colors.textSecondary }]}>Nalog</Text>
          <View
            style={[
              styles.card,
              { backgroundColor: theme.colors.surface, borderColor: theme.colors.border },
            ]}
          >
            <TouchableOpacity
              style={styles.settingRow}
              onPress={() => navigation.navigate('Profile')}
              accessibilityRole="button"
              accessibilityLabel="Profil"
              accessibilityHint="Otvara podatke o vašem nalogu"
            >
              <View style={styles.settingInfo}>
                <Text style={[styles.settingLabel, { color: theme.colors.text }]}>Profil</Text>
                <Text style={[styles.settingDescription, { color: theme.colors.textSecondary }]}>
                  Podaci o nalogu i odjava
                </Text>
              </View>
              <Text style={[styles.chevron, { color: theme.colors.textSecondary }]}>›</Text>
            </TouchableOpacity>
          </View>
        </View>

        <View style={styles.section}>
          <Text style={[styles.sectionTitle, { color: theme.colors.textSecondary }]}>
            O aplikaciji
          </Text>
          <View
            style={[
              styles.card,
              { backgroundColor: theme.colors.surface, borderColor: theme.colors.border },
            ]}
          >
            {/*
              Read-only informational row: there is nothing to open, so it is
              plain text rather than a tappable row that would lead nowhere.
            */}
            <View
              style={styles.settingRow}
              accessible
              accessibilityLabel={`Verzija aplikacije ${appVersionLabel()}`}
            >
              <View style={styles.settingInfo}>
                <Text style={[styles.settingLabel, { color: theme.colors.text }]}>Verzija</Text>
                <Text style={[styles.settingDescription, { color: theme.colors.textSecondary }]}>
                  {appVersionLabel()}
                </Text>
              </View>
            </View>
          </View>
        </View>
      </ScrollView>
      {button}
    </View>
  );
}

const styles = StyleSheet.create({
  container: {
    flex: 1,
  },
  scrollContent: {
    padding: 16,
    paddingBottom: 100,
    gap: 24,
  },
  section: {
    gap: 12,
  },
  sectionTitle: {
    fontSize: 13,
    fontWeight: '600',
    textTransform: 'uppercase',
    letterSpacing: 0.5,
    marginLeft: 4,
  },
  card: {
    borderRadius: 12,
    borderWidth: 1,
  },
  settingRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    padding: 16,
  },
  settingInfo: {
    flex: 1,
    gap: 4,
  },
  settingLabel: {
    fontSize: 16,
    fontWeight: '500',
  },
  settingDescription: {
    fontSize: 13,
    lineHeight: 18,
  },
  themeRow: {
    flexDirection: 'column',
    alignItems: 'stretch',
    gap: 12,
  },
  segmented: {
    flexDirection: 'row',
    borderRadius: 10,
    padding: 3,
    gap: 3,
  },
  segment: {
    flex: 1,
    minHeight: 44,
    borderRadius: 8,
    alignItems: 'center',
    justifyContent: 'center',
  },
  segmentPressed: {
    transform: [{ scale: 0.97 }],
  },
  segmentText: {
    fontSize: 14,
    fontWeight: '600',
  },
  chevron: {
    fontSize: 22,
  },
});
