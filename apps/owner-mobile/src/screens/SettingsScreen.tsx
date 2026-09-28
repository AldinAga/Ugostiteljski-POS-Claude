import React from 'react';
import { View, Text, StyleSheet, TouchableOpacity, ScrollView, Switch, Alert } from 'react-native';
import { useNavigation } from '@react-navigation/native';
import type { NativeStackNavigationProp } from '@react-navigation/native-stack';
import { useTheme } from '../stores/ThemeContext';
import { appVersionLabel } from '../utils/version';
import { MainStackParamList } from '../types';
import { PushStatusRow } from '../components/PushStatusRow';

export function SettingsScreen() {
  const { theme, isDark, setTheme } = useTheme();
  const navigation = useNavigation<NativeStackNavigationProp<MainStackParamList>>();

  const toggleTheme = async () => {
    try {
      await setTheme(!isDark);
    } catch {
      Alert.alert('Greska', 'Nije uspelo promeniti temu');
    }
  };

  return (
    <View style={[styles.container, { backgroundColor: theme.colors.background }]}>
      <ScrollView contentContainerStyle={styles.scrollContent}>
        <View style={styles.section}>
          <Text style={[styles.sectionTitle, { color: theme.colors.textSecondary }]}>Izgled</Text>
          <View
            style={[
              styles.card,
              { backgroundColor: theme.colors.surface, borderColor: theme.colors.border },
            ]}
          >
            <View style={styles.settingRow}>
              <View style={styles.settingInfo}>
                <Text style={[styles.settingLabel, { color: theme.colors.text }]}>Tamna tema</Text>
                <Text style={[styles.settingDescription, { color: theme.colors.textSecondary }]}>
                  Promeni izgled aplikacije
                </Text>
              </View>
              <Switch
                value={isDark}
                onValueChange={toggleTheme}
                accessibilityRole="switch"
                accessibilityLabel="Tamna tema"
                accessibilityState={{ checked: isDark }}
                trackColor={{ false: theme.colors.border, true: theme.colors.primary }}
                thumbColor="#FFFFFF"
              />
            </View>
          </View>
        </View>

        <View style={styles.section}>
          <Text style={[styles.sectionTitle, { color: theme.colors.textSecondary }]}>
            Obavestenja
          </Text>
          <View
            style={[
              styles.card,
              { backgroundColor: theme.colors.surface, borderColor: theme.colors.border },
            ]}
          >
            <PushStatusRow />
          </View>
        </View>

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
              accessibilityHint="Otvara podatke o vasem nalogu"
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
  chevron: {
    fontSize: 22,
  },
});
