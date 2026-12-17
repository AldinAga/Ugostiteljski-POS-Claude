import React, { useCallback, useEffect, useState } from 'react';
import {
  View,
  Text,
  StyleSheet,
  FlatList,
  TouchableOpacity,
  RefreshControl,
  ActivityIndicator,
  TextInput,
} from 'react-native';
import { Ionicons } from '@expo/vector-icons';
import { useTheme } from '../stores/ThemeContext';
import { useBackToTop } from '../components/BackToTop';
import { restaurantsApi } from '../api/restaurantsApi';
import { RestaurantListItem } from '../types';
import { formatCurrency } from '../utils';
import { MIN_TOUCH_TARGET } from '../utils/contrast';
import { classifyApiError } from '../api/apiErrors';
import { NotEntitledState } from '../components/ScreenState';

export function RestaurantsScreen() {
  const { theme } = useTheme();
  const { scrollProps, button } = useBackToTop();
  const [restaurants, setRestaurants] = useState<RestaurantListItem[]>([]);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [search, setSearch] = useState('');
  const [notEntitled, setNotEntitled] = useState(false);

  const loadRestaurants = useCallback(async (searchTerm?: string) => {
    try {
      setError(null);
      const result = await restaurantsApi.list({
        search: searchTerm || undefined,
        pageSize: 50,
      });
      setRestaurants(result.items);
      setNotEntitled(false);
    } catch (err) {
      if (classifyApiError(err) === 'not_entitled') {
        // Same rule as useResource: a plan gate is not a retryable error, and
        // the previous list must not stay on screen as if it were current.
        setRestaurants([]);
        setNotEntitled(true);
        return;
      }
      console.error('Failed to load restaurants:', err);
      setError('Nije moguće učitati restorane.');
    } finally {
      setLoading(false);
      setRefreshing(false);
    }
  }, []);

  useEffect(() => {
    void loadRestaurants();
  }, [loadRestaurants]);

  const onRefresh = useCallback(async () => {
    setRefreshing(true);
    await loadRestaurants(search);
  }, [loadRestaurants, search]);

  const onSearchSubmit = useCallback(() => {
    setLoading(true);
    void loadRestaurants(search);
  }, [loadRestaurants, search]);

  const getStatusColor = (status: string) => {
    switch (status) {
      case 'active':
        return theme.colors.success;
      case 'inactive':
        return theme.colors.warning;
      case 'suspended':
        return theme.colors.error;
      default:
        return theme.colors.textSecondary;
    }
  };

  const getStatusText = (status: string) => {
    switch (status) {
      case 'active':
        return 'Aktivan';
      case 'inactive':
        return 'Neaktivan';
      case 'suspended':
        return 'Suspendovan';
      default:
        return status;
    }
  };

  if (loading && restaurants.length === 0) {
    return (
      <View
        style={[styles.container, styles.centered, { backgroundColor: theme.colors.background }]}
      >
        <ActivityIndicator size="large" color={theme.colors.accentText} />
      </View>
    );
  }

  if (notEntitled) {
    return <NotEntitledState feature="Pregled restorana" plan="Starter" />;
  }

  return (
    <View style={[styles.container, { backgroundColor: theme.colors.background }]}>
      <View style={styles.searchRow}>
        <TextInput
          style={[
            styles.searchInput,
            {
              backgroundColor: theme.colors.surface,
              borderColor: theme.colors.inputBorder,
              color: theme.colors.text,
            },
          ]}
          accessibilityLabel="Pretraga restorana"
          placeholder="Pretraži restorane..."
          placeholderTextColor={theme.colors.textSecondary}
          value={search}
          onChangeText={setSearch}
          onSubmitEditing={onSearchSubmit}
          returnKeyType="search"
        />
        <TouchableOpacity
          style={[styles.searchButton, { backgroundColor: theme.colors.primary }]}
          onPress={onSearchSubmit}
          accessibilityRole="button"
          accessibilityLabel="Pretraži restorane"
        >
          <Ionicons name="search" size={20} color={theme.colors.onPrimary} />
        </TouchableOpacity>
      </View>

      {error ? (
        <View style={styles.errorBanner}>
          <Text
            accessibilityRole="alert"
            accessibilityLiveRegion="polite"
            style={[styles.errorText, { color: theme.colors.error }]}
          >
            {error}
          </Text>
          <TouchableOpacity
            style={styles.retryTarget}
            onPress={() => void loadRestaurants(search)}
            accessibilityRole="button"
            accessibilityLabel="Pokušaj ponovo"
          >
            <Text style={[styles.retryText, { color: theme.colors.accentText }]}>
              Pokušaj ponovo
            </Text>
          </TouchableOpacity>
        </View>
      ) : null}

      <FlatList
        {...scrollProps}
        data={restaurants}
        keyExtractor={(item) => item.id}
        contentContainerStyle={styles.listContent}
        refreshControl={
          <RefreshControl
            refreshing={refreshing}
            onRefresh={onRefresh}
            colors={[theme.colors.accentText]}
            tintColor={theme.colors.accentText}
          />
        }
        renderItem={({ item }) => (
          <TouchableOpacity
            style={[
              styles.card,
              { backgroundColor: theme.colors.surface, borderColor: theme.colors.border },
            ]}
            activeOpacity={0.7}
            accessibilityRole="button"
            accessibilityLabel={`${item.name}. ${getStatusText(item.status)}. ${item.tablesCount} stolova. Današnji promet ${formatCurrency(item.todayRevenue)}.`}
          >
            <View style={styles.cardHeader}>
              <View style={styles.restaurantInfo}>
                <Text style={[styles.restaurantName, { color: theme.colors.text }]}>
                  {item.name}
                </Text>
                <Text style={[styles.restaurantAddress, { color: theme.colors.textSecondary }]}>
                  {item.address}
                </Text>
              </View>
              <View
                style={[
                  styles.statusBadge,
                  { backgroundColor: getStatusColor(item.status) + '20' },
                ]}
              >
                <Text style={[styles.statusText, { color: getStatusColor(item.status) }]}>
                  {getStatusText(item.status)}
                </Text>
              </View>
            </View>
            <View style={[styles.cardStats, { borderTopColor: theme.colors.border }]}>
              <View style={styles.statItem}>
                <Text style={[styles.statValue, { color: theme.colors.text }]}>
                  {item.tablesCount}
                </Text>
                <Text style={[styles.statLabel, { color: theme.colors.textSecondary }]}>
                  Stolova
                </Text>
              </View>
              <View style={[styles.statDivider, { backgroundColor: theme.colors.border }]} />
              <View style={styles.statItem}>
                <Text style={[styles.statValue, { color: theme.colors.success }]}>
                  {formatCurrency(item.todayRevenue)}
                </Text>
                <Text style={[styles.statLabel, { color: theme.colors.textSecondary }]}>Danas</Text>
              </View>
            </View>
          </TouchableOpacity>
        )}
        ItemSeparatorComponent={() => <View style={styles.separator} />}
        ListEmptyComponent={
          <View style={styles.emptyState}>
            <Ionicons name="restaurant-outline" size={64} color={theme.colors.textSecondary} />
            <Text style={[styles.emptyText, { color: theme.colors.textSecondary }]}>
              Nema dodatih restorana
            </Text>
            <Text style={[styles.emptySubtext, { color: theme.colors.textSecondary }]}>
              Dodajte prvi restoran iz podešavanja
            </Text>
          </View>
        }
      />
      {button}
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
  },
  searchRow: {
    flexDirection: 'row',
    padding: 16,
    paddingBottom: 8,
    gap: 8,
  },
  searchInput: {
    flex: 1,
    height: 44,
    borderWidth: 1,
    borderRadius: 10,
    paddingHorizontal: 14,
    fontSize: 15,
  },
  searchButton: {
    width: 44,
    height: 44,
    borderRadius: 10,
    justifyContent: 'center',
    alignItems: 'center',
  },
  retryTarget: { minHeight: MIN_TOUCH_TARGET, justifyContent: 'center' },
  errorBanner: {
    paddingHorizontal: 16,
    paddingBottom: 8,
    gap: 4,
    alignItems: 'center',
  },
  errorText: {
    fontSize: 13,
    textAlign: 'center',
  },
  retryText: {
    fontSize: 13,
    fontWeight: '600',
  },
  listContent: {
    padding: 16,
    paddingTop: 8,
    gap: 12,
    flexGrow: 1,
  },
  card: {
    borderRadius: 12,
    padding: 16,
    borderWidth: 1,
  },
  cardHeader: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'flex-start',
    marginBottom: 16,
  },
  restaurantInfo: {
    flex: 1,
    marginRight: 12,
  },
  restaurantName: {
    fontSize: 16,
    fontWeight: '600',
    marginBottom: 4,
  },
  restaurantAddress: {
    fontSize: 13,
    lineHeight: 18,
  },
  statusBadge: {
    paddingHorizontal: 10,
    paddingVertical: 4,
    borderRadius: 20,
  },
  statusText: {
    fontSize: 11,
    fontWeight: '600',
    textTransform: 'uppercase',
  },
  cardStats: {
    flexDirection: 'row',
    borderTopWidth: 1,
    paddingTop: 16,
  },
  statItem: {
    flex: 1,
    alignItems: 'center',
  },
  statDivider: {
    width: 1,
    height: 32,
  },
  statValue: {
    fontSize: 16,
    fontWeight: '700',
    marginBottom: 2,
  },
  statLabel: {
    fontSize: 11,
  },
  separator: {
    height: 4,
  },
  emptyState: {
    flex: 1,
    alignItems: 'center',
    justifyContent: 'center',
    padding: 32,
    gap: 16,
  },
  emptyText: {
    fontSize: 16,
    fontWeight: '500',
  },
  emptySubtext: {
    fontSize: 13,
    textAlign: 'center',
  },
});
