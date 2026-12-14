import React, { useCallback, useMemo } from 'react';
import { View, Text, StyleSheet, FlatList, RefreshControl } from 'react-native';
import { useTheme } from '../stores/ThemeContext';
import { useBackToTop } from '../components/BackToTop';
import { DataFreshnessBar } from '../components/DataFreshnessBar';
import { EmptyState, ErrorState, LoadingState, NotEntitledState } from '../components/ScreenState';
import { FilterChips, ChipOption } from '../components/FilterChips';
import { useResource } from '../hooks/useResource';
import { usePersistedState } from '../hooks/usePersistedState';
import {
  inventoryApi,
  NormalizedReorderRow,
  ReorderReportRow,
  StockUrgency,
  Warehouse,
  normalizeReorderRows,
  sortReorderRows,
  summarizeReorder,
  urgencyLabel,
  reorderRowsInScope,
  warehousesInScope,
} from '../api/inventoryApi';
import { useLocationScope } from '../stores/LocationScopeContext';
import { LocationSwitcher } from '../components/LocationSwitcher';
import { formatQuantity } from '../utils';

/**
 * Inventory (EPIC-612 / Milestone G "Inventory").
 *
 * Scoped deliberately to the ONE inventory question an owner asks on a phone:
 * "what am I about to run out of?" — GET /inventory/reorder-report, optionally
 * narrowed by warehouse via GET /inventory/warehouses. The rest of the
 * inventory controller (movements, counts, receipts, purchase orders) is
 * data-entry work that belongs on the POS/admin surfaces, not a read-only
 * owner app, so it is not mirrored here.
 *
 * The report is already server-filtered to items below their reorder level,
 * and the urgency bands below reuse the exact thresholds the notification
 * engine fires on, so this screen and Alerts can never contradict each other.
 */
export function InventoryScreen() {
  const { theme } = useTheme();
  const { scrollProps, button } = useBackToTop();
  // Persisted across restarts (see usePersistedState).
  const [storedWarehouseId, setWarehouseId] = usePersistedState<string>(
    'inventory.warehouse',
    'all'
  );
  const { scope } = useLocationScope();

  const loadWarehouses = useCallback(() => inventoryApi.warehouses(), []);
  const warehouses = useResource<Warehouse[]>({
    key: 'inventory:warehouses',
    load: loadWarehouses,
    errorMessage: 'Nije moguće učitati magacine.',
  });

  const scopedWarehouses = useMemo(
    () => warehousesInScope(warehouses.data ?? [], scope),
    [warehouses.data, scope]
  );
  // A warehouse picked under another location is not selectable in this one.
  const warehouseId =
    storedWarehouseId === 'all' || scopedWarehouses.some((w) => w.id === storedWarehouseId)
      ? storedWarehouseId
      : 'all';

  const loadReport = useCallback(
    () => inventoryApi.reorderReport(warehouseId === 'all' ? undefined : { warehouseId }),
    [warehouseId]
  );

  const report = useResource<ReorderReportRow[]>({
    key: `inventory:reorder:${warehouseId}`,
    load: loadReport,
    errorMessage: 'Nije moguće učitati stanje zaliha.',
  });

  const rows = useMemo(
    () =>
      sortReorderRows(
        normalizeReorderRows(reorderRowsInScope(report.data ?? [], warehouses.data ?? [], scope))
      ),
    [report.data, warehouses.data, scope]
  );
  const summary = useMemo(() => summarizeReorder(rows), [rows]);

  const warehouseOptions = useMemo<Array<ChipOption<string>>>(
    () => [
      { value: 'all', label: 'Svi magacini' },
      ...scopedWarehouses.map((warehouse) => ({
        value: warehouse.id,
        label: warehouse.name,
      })),
    ],
    [scopedWarehouses]
  );

  const urgencyColor = (urgency: StockUrgency) => {
    switch (urgency) {
      case 'negative':
        return theme.colors.error;
      case 'out':
        return theme.colors.error;
      case 'low':
      default:
        return theme.colors.warning;
    }
  };

  if (report.loading && !report.data) {
    return <LoadingState message="Učitavanje zaliha..." />;
  }

  if (report.notEntitled || warehouses.notEntitled) {
    return <NotEntitledState feature="Zalihe" plan="Pro" />;
  }

  if (report.error && !report.data) {
    return <ErrorState message={report.error} onRetry={() => void report.reload()} />;
  }

  return (
    <View style={[styles.container, { backgroundColor: theme.colors.background }]}>
      <View style={styles.filters}>
        <View style={styles.switcher}>
          <LocationSwitcher />
        </View>
        {warehouseOptions.length > 1 ? (
          <FilterChips
            groupLabel="Magacin"
            options={warehouseOptions}
            selected={warehouseId}
            onSelect={setWarehouseId}
          />
        ) : null}
      </View>

      <DataFreshnessBar lastUpdatedAt={report.lastUpdatedAt} offline={report.offline} />

      {rows.length > 0 ? (
        <View
          style={styles.summaryRow}
          accessible
          accessibilityLabel={`${summary.items} artikala ispod minimuma. ${summary.negative} sa negativnim stanjem, ${summary.outOfStock} bez zaliha.`}
        >
          <Text style={[styles.summaryText, { color: theme.colors.textSecondary }]}>
            {summary.items} artikala ispod minimuma · {summary.outOfStock} bez zaliha ·{' '}
            {summary.negative} negativnih
          </Text>
        </View>
      ) : null}

      <FlatList
        {...scrollProps}
        data={rows}
        keyExtractor={(item: NormalizedReorderRow) => item.key}
        contentContainerStyle={styles.listContent}
        refreshControl={
          <RefreshControl
            refreshing={report.refreshing}
            onRefresh={() => void report.refresh()}
            colors={[theme.colors.accentText]}
            tintColor={theme.colors.accentText}
          />
        }
        ListEmptyComponent={
          <EmptyState
            icon="checkmark-done-outline"
            title="Sve zalihe su iznad minimuma"
            description="Nijedan artikal trenutno ne zahteva naručivanje."
          />
        }
        renderItem={({ item }) => {
          const color = urgencyColor(item.urgency);
          return (
            <View
              style={[
                styles.card,
                { backgroundColor: theme.colors.surface, borderColor: theme.colors.border },
              ]}
              accessible
              accessibilityLabel={`${item.name}. ${urgencyLabel(item.urgency)}. Na stanju ${formatQuantity(item.onHand)}, minimum ${formatQuantity(item.reorderLevel)}, naručiti ${formatQuantity(item.reorderQuantity)}.`}
            >
              <View style={styles.cardHeader}>
                <Text style={[styles.name, { color: theme.colors.text }]} numberOfLines={2}>
                  {item.name}
                </Text>
                <View style={[styles.badge, { backgroundColor: color + '20' }]}>
                  <Text style={[styles.badgeText, { color }]}>{urgencyLabel(item.urgency)}</Text>
                </View>
              </View>

              {item.sku ? (
                <Text style={[styles.sku, { color: theme.colors.textSecondary }]}>
                  SKU: {item.sku}
                </Text>
              ) : null}

              <View style={[styles.metrics, { borderTopColor: theme.colors.border }]}>
                <View style={styles.metric}>
                  <Text style={[styles.metricValue, { color }]}>{formatQuantity(item.onHand)}</Text>
                  <Text style={[styles.metricLabel, { color: theme.colors.textSecondary }]}>
                    Na stanju
                  </Text>
                </View>
                <View style={[styles.metricDivider, { backgroundColor: theme.colors.border }]} />
                <View style={styles.metric}>
                  <Text style={[styles.metricValue, { color: theme.colors.text }]}>
                    {formatQuantity(item.reorderLevel)}
                  </Text>
                  <Text style={[styles.metricLabel, { color: theme.colors.textSecondary }]}>
                    Minimum
                  </Text>
                </View>
                <View style={[styles.metricDivider, { backgroundColor: theme.colors.border }]} />
                <View style={styles.metric}>
                  <Text style={[styles.metricValue, { color: theme.colors.accentText }]}>
                    {formatQuantity(item.reorderQuantity)}
                  </Text>
                  <Text style={[styles.metricLabel, { color: theme.colors.textSecondary }]}>
                    Naručiti
                  </Text>
                </View>
              </View>
            </View>
          );
        }}
      />
      {button}
    </View>
  );
}

const styles = StyleSheet.create({
  container: {
    flex: 1,
  },
  switcher: { paddingHorizontal: 16 },
  filters: {
    paddingTop: 12,
    paddingBottom: 4,
  },
  summaryRow: {
    paddingHorizontal: 16,
    paddingBottom: 8,
  },
  summaryText: {
    fontSize: 12,
  },
  listContent: {
    padding: 16,
    paddingTop: 0,
    paddingBottom: 100,
    gap: 12,
    flexGrow: 1,
  },
  card: {
    borderRadius: 12,
    borderWidth: 1,
    padding: 16,
    gap: 4,
  },
  cardHeader: {
    flexDirection: 'row',
    alignItems: 'flex-start',
    justifyContent: 'space-between',
    gap: 12,
  },
  name: {
    flex: 1,
    fontSize: 16,
    fontWeight: '600',
  },
  badge: {
    paddingHorizontal: 10,
    paddingVertical: 4,
    borderRadius: 20,
  },
  badgeText: {
    fontSize: 11,
    fontWeight: '700',
    textTransform: 'uppercase',
  },
  sku: {
    fontSize: 12,
  },
  metrics: {
    flexDirection: 'row',
    borderTopWidth: 1,
    paddingTop: 12,
    marginTop: 8,
  },
  metric: {
    flex: 1,
    alignItems: 'center',
  },
  metricDivider: {
    width: 1,
    height: 32,
  },
  metricValue: {
    fontSize: 16,
    fontWeight: '700',
    marginBottom: 2,
  },
  metricLabel: {
    fontSize: 11,
  },
});
