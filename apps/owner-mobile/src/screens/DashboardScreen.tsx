import React, { useCallback } from 'react';
import {
  View,
  Text,
  StyleSheet,
  RefreshControl,
  ScrollView,
  TouchableOpacity,
  Alert,
} from 'react-native';
import { useNavigation, CompositeNavigationProp } from '@react-navigation/native';
import type { BottomTabNavigationProp } from '@react-navigation/bottom-tabs';
import type { NativeStackNavigationProp } from '@react-navigation/native-stack';
import { Ionicons } from '@expo/vector-icons';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { useTheme } from '../stores/ThemeContext';
import { useBackToTop } from '../components/BackToTop';
import { useAuth } from '../stores/AuthContext';
import { Card } from '../components/Card';
import { StatCard } from '../components/StatCard';
import { DataFreshnessBar } from '../components/DataFreshnessBar';
import { LoadingState, ErrorState, NotEntitledState } from '../components/ScreenState';
import { useResource } from '../hooks/useResource';
import { liveKey, topItemsKey } from '../utils/resourceKeys';
import {
  dashboardApi,
  ActivityItem,
  OwnerDashboardResponse,
  OwnerLiveResponse,
} from '../api/dashboardApi';
import { config } from '../utils/config';
import { formatCurrency, formatDate, formatMinor } from '../utils';
import { analyticsApi, toBusinessDate } from '../api/analyticsApi';
import { useLocations } from '../hooks/useLocations';
import type { TopItem } from '../utils/dashboardStats';
import {
  averageBill,
  cashCardSplit,
  locationRows,
  occupiedTables,
  scopedStatCards,
  topItems,
} from '../utils/dashboardStats';
import { CashCardTile } from '../components/CashCardTile';
import { useLocationScope } from '../stores/LocationScopeContext';
import { LocationSwitcher } from '../components/LocationSwitcher';
import { RestaurantBrand } from '../components/RestaurantBrand';
import { useLicenceLock } from '../licence/useLicenceLock';
import { screenTopInset } from '../utils/topInset';
import { MainStackParamList, MainTabParamList } from '../types';

/**
 * Phase 6 §5 polling fallback for the owner dashboard: the previous version
 * only ever refetched on mount or an explicit pull-to-refresh, so a screen
 * left open during service showed the exact same numbers until manually
 * pulled — the "live" claim was purely visual (a RefreshControl exists),
 * never actually kept the data current. 30s balances "feels live" against
 * hammering GET /owner/dashboard from every owner's phone simultaneously;
 * see useResource's refreshIntervalMs doc comment for the foreground-only /
 * silent-tick behaviour this relies on.
 */
const AUTO_REFRESH_INTERVAL_MS = 30_000;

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
  const { scrollProps, button } = useBackToTop();
  // The dashboard hides the tab header (its greeting is the header), so it
  // owns the status-bar inset itself.
  const insets = useSafeAreaInsets();
  // With a licence banner the layout already pads above it.
  const bannerVisible = !!useLicenceLock();
  const navigation = useNavigation<DashboardNavigation>();
  const { user, logout } = useAuth();

  const loadDashboard = useCallback(() => dashboardApi.getOwnerDashboard(), []);
  const dashboard = useResource<OwnerDashboardResponse>({
    key: 'owner:dashboard',
    load: loadDashboard,
    errorMessage: 'Nije moguće učitati podatke. Povucite nadole za ponovni pokušaj.',
    refreshIntervalMs: AUTO_REFRESH_INTERVAL_MS,
  });

  const { scope } = useLocationScope();
  const loadLive = useCallback(
    () => dashboardApi.getLive(scope === 'all' ? undefined : scope),
    [scope]
  );
  const live = useResource<OwnerLiveResponse>({
    key: liveKey(scope),
    load: loadLive,
    errorMessage: 'Uživo podaci nisu učitani.',
    refreshIntervalMs: AUTO_REFRESH_INTERVAL_MS,
  });

  // /analytics needs a UUID locationId, so "all" fans out per location.
  const locations = useLocations();
  const topLocationIds = scope !== 'all' ? [scope] : (locations.data ?? []).map((l) => l.id);
  const topKey = topLocationIds.join(',');
  const loadTop = useCallback(async () => {
    const day = toBusinessDate(new Date());
    const sets = await Promise.all(
      topLocationIds.map(
        async (locationId) =>
          (await analyticsApi.salesByItem({ locationId, from: day, to: day })).rows
      )
    );
    return topItems(sets);
    // topLocationIds is derived from topKey
  }, [topKey]);
  const top = useResource<TopItem[]>({
    key: topItemsKey(topKey),
    load: loadTop,
    errorMessage: 'Top artikli nisu učitani.',
    enabled: topLocationIds.length > 0,
    refreshIntervalMs: AUTO_REFRESH_INTERVAL_MS,
  });

  const stats = dashboard.data?.stats ?? null;
  const activity: ActivityItem[] = dashboard.data?.recentActivity ?? [];

  const handleLogout = () => {
    Alert.alert('Odjava', 'Da li ste sigurni da želite da se odjavite?', [
      { text: 'Odustani', style: 'cancel' },
      { text: 'Odjavi se', style: 'destructive', onPress: () => void logout() },
    ]);
  };

  /**
   * Every tile navigates to a screen that actually exists. The previous four
   * tiles all popped an "Ova funkcionalnost je u razvoju" alert; the two that
   * still had no destination (Zaposleni, which is a report dimension rather
   * than a screen, and a duplicate Podešavanja tab link) were removed rather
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
      label: 'Smene i kasa',
      hint: 'Otvara otvorene i zatvorene kase',
      icon: 'cash-outline',
      color: theme.colors.accentText,
      onPress: () => navigation.navigate('CashSessions'),
    },
    {
      label: 'Izveštaji',
      hint: 'Otvara izveštaje o prodaji',
      icon: 'bar-chart-outline',
      color: theme.colors.accentText,
      onPress: () => navigation.navigate('ReportsTab'),
    },
    {
      label: 'Upozorenja',
      hint: 'Otvara listu obaveštenja i upozorenja',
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
    ...(config.features.cogsMargin
      ? [
          {
            label: 'Marža (COGS)',
            hint: 'Otvara maržu iz snimljenog troška',
            icon: 'trending-up-outline' as keyof typeof Ionicons.glyphMap,
            color: theme.colors.accentText,
            onPress: () => navigation.navigate('CogsMargin'),
          },
        ]
      : []),
    {
      label: 'Restorani',
      hint: 'Otvara listu restorana',
      icon: 'restaurant-outline',
      color: theme.colors.success,
      onPress: () => navigation.navigate('RestaurantsTab'),
    },
  ];

  const statCards = scopedStatCards(stats, dashboard.data?.byLocation, scope, formatCurrency);
  const split = cashCardSplit(stats, scope);
  const avg = averageBill(stats, dashboard.data?.byLocation, scope);
  const tables = scope === 'all' ? occupiedTables(stats) : null;
  const lokali = locationRows(dashboard.data?.byLocation, formatCurrency);
  const liveValue = (n: number | undefined) => (n === undefined ? '–' : String(n));

  if (dashboard.loading && !dashboard.data) {
    return <LoadingState message="Učitavanje..." />;
  }

  if (dashboard.notEntitled) {
    return <NotEntitledState feature="Pregled poslovanja" plan="Starter" />;
  }

  if (dashboard.error && !dashboard.data) {
    return <ErrorState message={dashboard.error} onRetry={() => void dashboard.reload()} />;
  }

  return (
    <View style={[styles.container, { backgroundColor: theme.colors.background }]}>
      <ScrollView
        {...scrollProps}
        style={styles.scrollView}
        refreshControl={
          <RefreshControl
            refreshing={dashboard.refreshing}
            onRefresh={() => void dashboard.refresh()}
            colors={[theme.colors.accentText]}
            tintColor={theme.colors.accentText}
          />
        }
        contentContainerStyle={[
          styles.scrollContent,
          { paddingTop: screenTopInset(false, bannerVisible, insets.top) + 16 },
        ]}
      >
        <RestaurantBrand tenantId={user?.tenantId} />

        <View style={styles.header}>
          <View style={styles.welcome}>
            <Text style={[styles.welcomeText, { color: theme.colors.textSecondary }]}>
              Dobrodošli,
            </Text>
            <Text style={[styles.nameText, { color: theme.colors.text }]}>
              {user?.firstName || 'Vlasnik'}
            </Text>
          </View>
          <TouchableOpacity
            style={[styles.logoutButton, { borderColor: theme.colors.border }]}
            onPress={handleLogout}
            accessibilityRole="button"
            accessibilityLabel="Odjava"
            accessibilityHint="Odjavljuje vas iz aplikacije"
          >
            <Text style={[styles.logoutButtonText, { color: theme.colors.error }]}>Odjava</Text>
          </TouchableOpacity>
        </View>

        <LocationSwitcher />

        <DataFreshnessBar lastUpdatedAt={dashboard.lastUpdatedAt} offline={dashboard.offline} />

        <View style={styles.section}>
          <Text
            accessibilityRole="header"
            style={[styles.sectionTitle, { color: theme.colors.text }]}
          >
            Pregled poslovanja
          </Text>
          <View style={styles.statsGrid}>
            {statCards.slice(0, 1).map((stat) => (
              <StatCard
                key={stat.label}
                variant="hero"
                label={stat.label}
                value={stat.value}
                change={stat.change}
                tone={stat.tone}
              />
            ))}
            <View style={styles.kpiRow}>
              {statCards.slice(1).map((stat) => (
                <StatCard
                  key={stat.label}
                  label={stat.label}
                  value={stat.value}
                  change={stat.change}
                  tone={stat.tone}
                />
              ))}
              {avg !== null ? (
                <StatCard label="Prosečan račun" value={formatCurrency(avg)} />
              ) : null}
              {tables ? <StatCard label="Zauzeti stolovi" value={tables} /> : null}
            </View>
            {split ? <CashCardTile split={split} /> : null}
          </View>
        </View>

        <View style={styles.section}>
          <Text
            accessibilityRole="header"
            style={[styles.sectionTitle, { color: theme.colors.text }]}
          >
            Uživo
          </Text>
          {live.notEntitled ? (
            <Text style={{ color: theme.colors.textSecondary }}>
              Uživo prikaz nije u vašem paketu.
            </Text>
          ) : live.error && !live.data ? (
            <Text
              accessibilityRole="alert"
              accessibilityLiveRegion="polite"
              style={{ color: theme.colors.error }}
            >
              {live.error}
            </Text>
          ) : (
            <>
              <DataFreshnessBar lastUpdatedAt={live.lastUpdatedAt} offline={live.offline} />
              <View style={styles.kpiRow}>
                {tables ? null : (
                  <StatCard
                    label="Zauzeti stolovi"
                    value={liveValue(live.data?.totals.openTables)}
                  />
                )}
                <StatCard
                  label="Zahtevi gostiju"
                  value={liveValue(live.data?.totals.openGuestRequests)}
                />
              </View>
            </>
          )}
        </View>

        {lokali.length > 0 ? (
          <View style={styles.section}>
            <Text
              accessibilityRole="header"
              style={[styles.sectionTitle, { color: theme.colors.text }]}
            >
              Lokali
            </Text>
            <Card>
              {lokali.map((l) => (
                <View key={l.id} style={styles.rankRow}>
                  <Text style={[styles.rankName, { color: theme.colors.text }]} numberOfLines={1}>
                    {l.name}
                  </Text>
                  <Text style={[styles.rankValue, { color: theme.colors.text }]}>{l.revenue}</Text>
                  <Text
                    style={[
                      styles.rankDelta,
                      {
                        color:
                          l.tone === 'positive'
                            ? theme.colors.success
                            : l.tone === 'negative'
                              ? theme.colors.error
                              : theme.colors.textSecondary,
                      },
                    ]}
                  >
                    {l.change}
                  </Text>
                </View>
              ))}
            </Card>
          </View>
        ) : null}

        <View style={styles.section}>
          <Text
            accessibilityRole="header"
            style={[styles.sectionTitle, { color: theme.colors.text }]}
          >
            Top 5 artikala
          </Text>
          {top.notEntitled ? (
            <Text style={{ color: theme.colors.textSecondary }}>
              Prikaz artikala nije u vašem paketu.
            </Text>
          ) : top.error && !top.data ? (
            <Text
              accessibilityRole="alert"
              accessibilityLiveRegion="polite"
              style={{ color: theme.colors.error }}
            >
              {top.error}
            </Text>
          ) : !top.data || top.data.length === 0 ? (
            <Text accessibilityLiveRegion="polite" style={{ color: theme.colors.textSecondary }}>
              {top.loading ? 'Učitavanje...' : 'Nema prodaje danas.'}
            </Text>
          ) : (
            <>
              <DataFreshnessBar lastUpdatedAt={top.lastUpdatedAt} offline={top.offline} />
              <Card>
                {top.data.map((item, i) => (
                  <View key={item.key} style={styles.rankRow}>
                    <Text style={[styles.rankName, { color: theme.colors.text }]} numberOfLines={1}>
                      {`${i + 1}. ${item.name}`}
                    </Text>
                    <Text style={[styles.rankValue, { color: theme.colors.text }]}>
                      {formatMinor(item.revenueMinor)}
                    </Text>
                    <Text style={[styles.rankDelta, { color: theme.colors.textSecondary }]}>
                      {`${item.quantity}x`}
                    </Text>
                  </View>
                ))}
              </Card>
            </>
          )}
        </View>

        <View style={styles.section}>
          <Text
            accessibilityRole="header"
            style={[styles.sectionTitle, { color: theme.colors.text }]}
          >
            Brze akcije
          </Text>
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
          <Text
            accessibilityRole="header"
            style={[styles.sectionTitle, { color: theme.colors.text }]}
          >
            Poslednje aktivnosti
          </Text>
          {activity.length === 0 ? (
            <Card>
              <Text style={[styles.emptyState, { color: theme.colors.textSecondary }]}>
                Nema nedavnih aktivnosti. Podaci će se prikazati kada restorani počnu sa radom.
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
      {button}
    </View>
  );
}

const styles = StyleSheet.create({
  container: {
    flex: 1,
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
    fontSize: 15,
  },
  nameText: {
    fontSize: 30,
    fontWeight: '700',
    letterSpacing: -0.5,
  },
  logoutButton: {
    paddingHorizontal: 16,
    minHeight: 44,
    justifyContent: 'center',
    borderRadius: 14,
    borderWidth: 1,
  },
  logoutButtonText: {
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
  kpiRow: {
    flexDirection: 'row',
    flexWrap: 'wrap',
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
    borderRadius: 16,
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
  rankRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    paddingVertical: 6,
  },
  rankName: {
    flex: 1,
    fontSize: 14,
  },
  rankValue: {
    fontSize: 14,
    fontWeight: '600',
    fontVariant: ['tabular-nums'],
  },
  rankDelta: {
    minWidth: 48,
    textAlign: 'right',
    fontSize: 12,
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
