import React from 'react';
import { View, Text, StyleSheet, TouchableOpacity, ScrollView, Alert } from 'react-native';
import { useTheme } from '../stores/ThemeContext';
import { useAuth } from '../stores/AuthContext';
import { useNavigation } from '@react-navigation/native';
import type { NativeStackNavigationProp } from '@react-navigation/native-stack';
import { config } from '../utils/config';
import { useBackToTop } from '../components/BackToTop';
import type { MainStackParamList } from '../types';

export function ProfileScreen() {
  const navigation = useNavigation<NativeStackNavigationProp<MainStackParamList>>();
  const { theme } = useTheme();
  const { user, logout } = useAuth();
  const { scrollProps, button } = useBackToTop();

  const getInitials = () => {
    if (!user) return '?';
    return `${user.firstName?.[0] || ''}${user.lastName?.[0] || ''}`.toUpperCase();
  };

  const handleLogout = () => {
    Alert.alert('Odjava', 'Da li ste sigurni da želite da se odjavite?', [
      { text: 'Odustani', style: 'cancel' },
      { text: 'Odjavi se', style: 'destructive', onPress: logout },
    ]);
  };

  return (
    <View style={[styles.container, { backgroundColor: theme.colors.background }]}>
      <ScrollView {...scrollProps} contentContainerStyle={styles.scrollContent}>
        <View style={styles.header}>
          <View style={[styles.avatar, { backgroundColor: theme.colors.primary }]}>
            <Text style={[styles.avatarText, { color: theme.colors.onPrimary }]}>
              {getInitials()}
            </Text>
          </View>
          <Text style={[styles.name, { color: theme.colors.text }]}>
            {user ? `${user.firstName} ${user.lastName}` : 'Vlasnik'}
          </Text>
          <Text style={[styles.email, { color: theme.colors.textSecondary }]}>
            {user?.email ?? ''}
          </Text>
          <Text style={[styles.role, { color: theme.colors.accentText }]}>
            {user?.role === 'admin' ? 'Administrator' : 'Vlasnik'}
          </Text>
        </View>

        {config.features.license ? (
          <TouchableOpacity
            style={[
              styles.licenseButton,
              { borderColor: theme.colors.border, backgroundColor: theme.colors.surface },
            ]}
            onPress={() => navigation.navigate('License')}
            accessibilityRole="button"
            accessibilityLabel="Licenca i pretplata"
          >
            <Text style={[styles.logoutText, { color: theme.colors.text }]}>
              Licenca i pretplata
            </Text>
          </TouchableOpacity>
        ) : null}

        <TouchableOpacity
          style={[styles.logoutButton, { backgroundColor: theme.colors.error }]}
          onPress={handleLogout}
          accessibilityRole="button"
          accessibilityLabel="Odjava"
        >
          <Text style={[styles.logoutText, { color: theme.colors.onError }]}>Odjava</Text>
        </TouchableOpacity>

        <Text style={[styles.version, { color: theme.colors.textSecondary }]}>
          Ugostiteljski POS v0.1.0
        </Text>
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
  header: {
    alignItems: 'center',
    gap: 8,
    paddingVertical: 24,
  },
  avatar: {
    width: 80,
    height: 80,
    borderRadius: 40,
    justifyContent: 'center',
    alignItems: 'center',
  },
  avatarText: {
    fontSize: 32,
    fontWeight: '700',
  },
  name: {
    fontSize: 22,
    fontWeight: '700',
  },
  email: {
    fontSize: 14,
  },
  role: {
    fontSize: 14,
    fontWeight: '600',
  },
  licenseButton: {
    borderRadius: 12,
    borderWidth: 1,
    padding: 16,
    minHeight: 44,
    alignItems: 'center',
  },
  logoutButton: {
    borderRadius: 12,
    padding: 16,
    alignItems: 'center',
  },
  logoutText: {
    fontSize: 16,
    fontWeight: '600',
  },
  version: {
    textAlign: 'center',
    fontSize: 12,
  },
});
