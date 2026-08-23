import React from 'react';
import { View, Text, StyleSheet, TouchableOpacity, ScrollView, Alert } from 'react-native';
import { Ionicons } from '@expo/vector-icons';
import { useTheme } from '../stores/ThemeContext';
import { useAuth } from '../stores/AuthContext';

export function ProfileScreen() {
  const { theme } = useTheme();
  const { user, logout } = useAuth();

  const getInitials = () => {
    if (!user) return '?';
    return `${user.firstName?.[0] || ''}${user.lastName?.[0] || ''}`.toUpperCase();
  };

  const handleLogout = () => {
    Alert.alert('Odjava', 'Da li ste sigurni da zelite da se odjavite?', [
      { text: 'Odustani', style: 'cancel' },
      { text: 'Odjavi se', style: 'destructive', onPress: logout },
    ]);
  };

  const showComingSoon = (feature: string) => {
    Alert.alert(feature, 'Ova funkcionalnost je u razvoju i bice dostupna u buducim iteracijama.', [
      { text: 'OK' },
    ]);
  };

  const menuItems = [
    {
      icon: 'person-circle-outline',
      label: 'Licni podaci',
      onPress: () => showComingSoon('Licni podaci'),
    },
    {
      icon: 'notifications-outline',
      label: 'Obavestenja',
      onPress: () => showComingSoon('Obavestenja'),
    },
    {
      icon: 'help-circle-outline',
      label: 'Pomoc i podrska',
      onPress: () => showComingSoon('Pomoc i podrska'),
    },
    {
      icon: 'document-text-outline',
      label: 'Uslovi koriscenja',
      onPress: () => showComingSoon('Uslovi koriscenja'),
    },
    {
      icon: 'shield-checkmark-outline',
      label: 'Privatnost i bezbednost',
      onPress: () => showComingSoon('Privatnost'),
    },
  ];

  return (
    <View style={[styles.container, { backgroundColor: theme.colors.background }]}>
      <ScrollView contentContainerStyle={styles.scrollContent}>
        <View style={styles.header}>
          <View style={[styles.avatar, { backgroundColor: theme.colors.primary }]}>
            <Text style={styles.avatarText}>{getInitials()}</Text>
          </View>
          <Text style={[styles.name, { color: theme.colors.text }]}>
            {user ? `${user.firstName} ${user.lastName}` : 'Vlasnik'}
          </Text>
          <Text style={[styles.email, { color: theme.colors.textSecondary }]}>
            {user?.email || 'email@example.com'}
          </Text>
          <Text style={[styles.role, { color: theme.colors.primary }]}>
            {user?.role === 'admin' ? 'Administrator' : 'Vlasnik'}
          </Text>
        </View>

        <View
          style={[
            styles.menuCard,
            { backgroundColor: theme.colors.surface, borderColor: theme.colors.border },
          ]}
        >
          {menuItems.map((item, index) => (
            <React.Fragment key={item.label}>
              {index > 0 && (
                <View style={[styles.separator, { backgroundColor: theme.colors.border }]} />
              )}
              <TouchableOpacity style={styles.menuItem} onPress={item.onPress}>
                <Ionicons
                  name={item.icon as keyof typeof Ionicons.glyphMap}
                  size={22}
                  color={theme.colors.primary}
                />
                <Text style={[styles.menuLabel, { color: theme.colors.text }]}>{item.label}</Text>
                <Ionicons name="chevron-forward" size={20} color={theme.colors.textSecondary} />
              </TouchableOpacity>
            </React.Fragment>
          ))}
        </View>

        <TouchableOpacity
          style={[styles.logoutButton, { backgroundColor: theme.colors.error }]}
          onPress={handleLogout}
        >
          <Text style={styles.logoutText}>Odjava</Text>
        </TouchableOpacity>

        <Text style={[styles.version, { color: theme.colors.textSecondary }]}>
          Ugostiteljski POS v0.1.0
        </Text>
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
    color: '#FFFFFF',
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
  menuCard: {
    borderRadius: 12,
    borderWidth: 1,
    overflow: 'hidden',
  },
  menuItem: {
    flexDirection: 'row',
    alignItems: 'center',
    padding: 16,
    gap: 12,
  },
  menuLabel: {
    flex: 1,
    fontSize: 15,
    fontWeight: '500',
  },
  separator: {
    height: StyleSheet.hairlineWidth,
    marginHorizontal: 16,
  },
  logoutButton: {
    borderRadius: 12,
    padding: 16,
    alignItems: 'center',
  },
  logoutText: {
    color: '#FFFFFF',
    fontSize: 16,
    fontWeight: '600',
  },
  version: {
    textAlign: 'center',
    fontSize: 12,
  },
});
