import React, { useCallback, useEffect, useState } from 'react';
import {
  View,
  Text,
  StyleSheet,
  RefreshControl,
  ScrollView,
  TouchableOpacity,
  Alert,
  ActivityIndicator,
} from 'react-native';
import { useNavigation, CompositeNavigationProp } from '@react-navigation/native';
import type { BottomTabNavigationProp } from '@react-navigation/bottom-tabs';
import type { NativeStackNavigationProp } from '@react-navigation/native-stack';
import { Ionicons } from '@expo/vector-icons';
import { useTheme } from '../stores/ThemeContext';
import { useAuth } from '../stores/AuthContext';
import { Card } from '../components/Card';
import { StatCard } from '../components/StatCard';
import { dashboardApi, ActivityItem } from '../api/dashboardApi';
import { formatCurrency, formatDate } from '../utils';
import { DashboardStats, MainStackParamList, MainTabParamList } from '../types';

/**
 * The dashboard sits inside the tab navigator, which itself sits inside the
 * main stack — so it can navigate to a sibling tab AND to a pushed stack
 * screen. Composing both navigation props keeps that type-safe instead of
 * casting to `any`.
 */
type DashboardNavigation = CompositeNavigationProp<
  BottomTabNavigationProp<MainTabParamList, 'DashboardTab'>,
  NativeStackNavigationProp<MainStackParamList>
>;

export function DashboardScreen() {
  const { theme } = useTheme();
  const navigation = useNavigation<DashboardNavigation>();
  const { user, logout } = useAuth();
  const [refreshing, setRefreshing] = useState(false);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [stats, setStats] = useState<DashboardStats | null>(null);
  const [activity, setActivity] = useState<ActivityItem[]>([]);

  const loadDashboard = useCallback(async () => {
    try {
      setError(null);
      const data = await dashboardApi.getOwnerDashboard();
      setStats(data.stats);
      setActivity(data.recentActivity);
    } catch (err) {
      console.error('Failed to load dashboard:', err);
      setError('Nije moguce ucitati podatke. Povucite nadole za ponovni pokusaj.');
    } finally {
      setLoading(false);
      setRefreshing(false);
    }
  }, []);

  useEffect(() => {
    void loadDashboard();
  }, [loadDashboard]);

  const onRefresh = useCallback(async () => {
    setRefreshing(true);
    await loadDashboard();
  }, [loadDashboard]);

  const handleLogout = () => {
    Alert.alert('Odjava', 'Da li ste sigurni da zelite da se odjavite?', [
      { text: 'Odustani', style: 'cancel' },
      { text: 'Odjavi se', style: 'destructive', onPress: () => void logout() },
    ]);
  };

  /**
   * Every tile navigates to a screen that actually exists. The previous four
   * tiles all popped an "Ova funkcionalnost je u razvoju" alert; the two that
   * still had no destination (Zaposleni, which is a report dimension rather
   * than a screen, and a duplicate Podesavanja tab link) were removed rather
   * than left as dead affordances.
   */
  const quickActions: Array<{
    label: string;
    hint: string;
    icon: keyof typeof Ionicons.glyphMap;
    color: string;
    onPress: () => void;
  }> = [
    {
      label: 'Izvestaji',
      hint: 'Otvara izvestaje o prodaji',
      icon: 'bar-chart-outline',
      color: theme.colors.primary,
      onPress: () => navigation.navigate('ReportsTab'),
    },
    {
      label: 'Upozorenja',
      hint: 'Otvara listu obavestenja i upozorenja',
      icon: 'notifications-outline',
      color: theme.colors.error,
      onPress: () => navigation.navigate('AlertsTab'),
    },
    {
      label: 'Zalihe',
      hint: 'Otvara artikle ispod minimuma zaliha',
      icon: 'cube-outline',
      color: theme.colors.warning,
      onPress: () => navigation.navigate('Inventory'),
    },
    {
      label: 'Restorani',
      hint: 'Otvara listu restorana',
      icon: 'restaurant-outline',
      color: theme.colors.success,
      onPress: () => navigation.navigate('RestaurantsTab'),
    },
  ];

  const statCards = stats
    ? [
        {
          label: 'Ukupni prihod',
          value: formatCurrency(stats.totalRevenue),
          change: stats.revenueChange,
          positive: !stats.revenueChange.startsWith('-'),
        },
        {
          label: 'Porudzbine danas',
          value: String(stats.ordersToday),
          change: stats.ordersChange,
          positive: !stats.ordersChange.startsWith('-'),
        },
        {
          label: 'Aktivni stolovi',
          value: `${stats.activeTables.active}/${stats.activeTables.total}`,
          change: '',
          positive: true,
        },
        {
          label: 'Prosecna ocena',
          value: stats.averageRating.toFixed(1),
          change: stats.ratingChange,
          positive: !stats.ratingChange.startsWith('-'),
        },
      ]
    : [];

  if (loading && !stats) {
    return (
      <View
        style={[styles.container, styles.centered, { backgroundColor: theme.colors.background }]}
      >
        <ActivityIndicator size="large" color={theme.colors.primary} />
        <Text style={[styles.loadingText, { color: theme.colors.textSecondary }]}>
          Ucitavanje...
        </Text>
      </View>
    );
  }

  return (
    <View style={[styles.container, { backgroundColor: theme.colors.background }]}>
      <ScrollView
        style={styles.scrollView}
        refreshControl={
          <RefreshControl
            refreshing={refreshing}
            onRefresh={onRefresh}
            colors={[theme.colors.primary]}
            tintColor={theme.colors.primary}
          />
        }
        contentContainerStyle={styles.scrollContent}
      >
        <View style={styles.header}>
          <View style={styles.welcome}>
            <Text style={[styles.welcomeText, { color: theme.colors.textSecondary }]}>
              Dobrodosli,
            </Text>
            <Text style={[styles.nameText, { color: theme.colors.text }]}>
              {user?.firstName || 'Vlasnik'}
            </Text>
          </View>
          <TouchableOpacity
            style={[styles.logoutButton, { backgroundColor: theme.colors.error }]}
            onPress={handleLogout}
            accessibilityRole="button"
            accessibilityLabel="Odjava"
            accessibilityHint="Odjavljuje vas iz aplikacije"
          >
            <Text style={styles.logoutButtonText}>Odjava</Text>
          </TouchableOpacity>
        </View>

        {error ? (
          <Card style={styles.errorCard}>
            <Text style={[styles.errorText, { color: theme.colors.error }]}>{error}</Text>
            <TouchableOpacity
              onPress={() => void loadDashboard()}
              accessibilityRole="button"
              accessibilityLabel="Pokusaj ponovo"
              accessibilityHint="Ponovo ucitava podatke kontrolne table"
            >
              <Text style={[styles.retryText, { color: theme.colors.primary }]}>
                Pokusaj ponovo
              </Text>
            </TouchableOpacity>
          </Card>
        ) : null}

        <View style={styles.section}>
          <Text style={[styles.sectionTitle, { color: theme.colors.text }]}>
            Pregled poslovanja
          </Text>
          <View style={styles.statsGrid}>
            {statCards.map((stat, index) => (
              <StatCard
                key={index}
                label={stat.label}
                value={stat.value}
                change={stat.change}
                positive={stat.positive}
              />
            ))}
          </View>
        </View>

        <View style={styles.section}>
          <Text style={[styles.sectionTitle, { color: theme.colors.text }]}>Brze akcije</Text>
          <View style={styles.actionsGrid}>
            {quickActions.map((action) => (
              <TouchableOpacity
                key={action.label}
                style={[
                  styles.actionCard,
                  { backgroundColor: theme.colors.surface, borderColor: theme.colors.border },
                ]}
                onPress={action.onPress}
                accessibilityRole="button"
                accessibilityLabel={action.label}
                accessibilityHint={action.hint}
              >
                <Ionicons name={action.icon} size={26} color={action.color} />
                <Text style={[styles.actionLabel, { color: theme.colors.text }]}>
                  {action.label}
                </Text>
              </TouchableOpacity>
            ))}
          </View>
        </View>

        <View style={styles.section}>
          <Text style={[styles.sectionTitle, { color: theme.colors.text }]}>
            Poslednje aktivnosti
          </Text>
          {activity.length === 0 ? (
            <Card>
              <Text style={[styles.emptyState, { color: theme.colors.textSecondary }]}>
                Nema nedavnih aktivnosti. Podaci ce se prikazati kada restorani pocnu sa radom.
              </Text>
            </Card>
          ) : (
            activity.map((item) => (
              <Card key={item.id} style={styles.activityCard}>
                <Text style={[styles.activityTitle, { color: theme.colors.text }]}>
                  {item.title}
                </Text>
                <Text style={[styles.activityDesc, { color: theme.colors.textSecondary }]}>
                  {item.description}
                </Text>
                <Text style={[styles.activityTime, { color: theme.colors.textSecondary }]}>
                  {formatDate(item.timestamp, 'long')}
                </Text>
              </Card>
            ))
          )}
        </View>
      </ScrollView>
    </View>
  );
}

const styles = StyleSheet.create({
  container: {
    flex: 1,
  },
  centered: {
    justifyContent: 'center',
    alignItems: 'center',
    gap: 12,
  },
  loadingText: {
    fontSize: 14,
  },
  scrollView: {
    flex: 1,
  },
  scrollContent: {
    padding: 16,
    paddingBottom: 100,
    gap: 24,
  },
  header: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
    paddingHorizontal: 8,
  },
  welcome: {
    gap: 4,
  },
  welcomeText: {
    fontSize: 14,
  },
  nameText: {
    fontSize: 24,
    fontWeight: '700',
  },
  logoutButton: {
    paddingHorizontal: 16,
    paddingVertical: 8,
    borderRadius: 8,
  },
  logoutButtonText: {
    color: '#FFFFFF',
    fontSize: 14,
    fontWeight: '600',
  },
  section: {
    gap: 12,
  },
  sectionTitle: {
    fontSize: 18,
    fontWeight: '600',
  },
  statsGrid: {
    gap: 12,
  },
  actionsGrid: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: 12,
    justifyContent: 'space-between',
  },
  actionCard: {
    width: '48%',
    aspectRatio: 1.4,
    borderRadius: 12,
    borderWidth: 1,
    justifyContent: 'center',
    alignItems: 'center',
    gap: 10,
  },
  actionLabel: {
    fontSize: 14,
    fontWeight: '500',
    textAlign: 'center',
  },
  emptyState: {
    textAlign: 'center',
    padding: 32,
    fontSize: 14,
    lineHeight: 20,
  },
  errorCard: {
    gap: 8,
    alignItems: 'center',
  },
  errorText: {
    fontSize: 14,
    textAlign: 'center',
  },
  retryText: {
    fontSize: 14,
    fontWeight: '600',
  },
  activityCard: {
    gap: 4,
    marginBottom: 8,
  },
  activityTitle: {
    fontSize: 15,
    fontWeight: '600',
  },
  activityDesc: {
    fontSize: 13,
  },
  activityTime: {
    fontSize: 11,
    marginTop: 4,
  },
});
