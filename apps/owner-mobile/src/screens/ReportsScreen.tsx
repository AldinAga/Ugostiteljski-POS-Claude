import React, { useCallback, useMemo } from 'react';
import { View, Text, StyleSheet, FlatList, RefreshControl } from 'react-native';
import { useTheme } from '../stores/ThemeContext';
import { DataFreshnessBar } from '../components/DataFreshnessBar';
import { EmptyState, ErrorState, LoadingState, NotEntitledState } from '../components/ScreenState';
import { FilterChips, ChipOption } from '../components/FilterChips';
import { StatCard } from '../components/StatCard';
import { useResource } from '../hooks/useResource';
import { useLocations } from '../hooks/useLocations';
import { usePersistedState } from '../hooks/usePersistedState';
import {
  analyticsApi,
  DailySalesRow,
  RANGE_PRESETS,
  RangePresetKey,
  ReportTab,
  REPORT_TABS,
  SalesByEmployeeRow,
  SalesByItemRow,
  formatShare,
  presetRange,
  revenueShare,
  totalDailySales,
} from '../api/analyticsApi';
import { formatMinor, formatQuantity } from '../utils';

const RANGE_OPTIONS: Array<ChipOption<RangePresetKey>> = RANGE_PRESETS.map((preset) => ({
  value: preset.key,
  label: preset.label,
}));

const TAB_OPTIONS: Array<ChipOption<ReportTab>> = REPORT_TABS.map((tab) => ({
  value: tab.key,
  label: tab.label,
}));

type AnyRow = DailySalesRow | SalesByItemRow | SalesByEmployeeRow;

/**
 * Reports (EPIC-626 / Milestone E).
 *
 * Uses the same three analytics endpoints as apps/admin-web's working Reports
 * page — /analytics/sales/daily, /by-item, /by-employee — with the same
 * required `locationId` UUID and 'YYYY-MM-DD' business-date range. See
 * src/api/analyticsApi.ts for the contract notes.
 *
 * Money is rendered from integer minor units via formatMinor(); nothing here
 * divides by 100 inline (Phase 6 §37).
 */
export function ReportsScreen() {
  const { theme } = useTheme();
  // Persisted across restarts (see usePersistedState). The empty-string
  // default for locationId is meaningful: it means "fall back to the first
  // location once the list loads".
  const [tab, setTab] = usePersistedState<ReportTab>(
    'reports.tab',
    'daily',
    REPORT_TABS.map((t) => t.key)
  );
  const [rangeKey, setRangeKey] = usePersistedState<RangePresetKey>(
    'reports.range',
    '7d',
    RANGE_PRESETS.map((p) => p.key)
  );
  const [locationId, setLocationId] = usePersistedState<string>('reports.location', '');

  const locations = useLocations();

  // The analytics endpoints require a locationId, so default to the first
  // location once the list resolves rather than sitting on an empty screen —
  // the same fallback admin-web's Reports page makes.
  const effectiveLocationId = locationId || locations.data?.[0]?.id || '';
  const hasLocation = Boolean(effectiveLocationId);

  const range = useMemo(() => {
    const preset = RANGE_PRESETS.find((entry) => entry.key === rangeKey) ?? RANGE_PRESETS[0];
    return presetRange(preset.days);
  }, [rangeKey]);

  const params = useMemo(
    () => ({ locationId: effectiveLocationId, from: range.from, to: range.to }),
    [effectiveLocationId, range.from, range.to]
  );

  const load = useCallback(async (): Promise<AnyRow[]> => {
    if (tab === 'daily') return (await analyticsApi.salesDaily(params)).rows;
    if (tab === 'by-item') return (await analyticsApi.salesByItem(params)).rows;
    return (await analyticsApi.salesByEmployee(params)).rows;
  }, [tab, params]);

  const report = useResource<AnyRow[]>({
    key: `analytics:${tab}:${effectiveLocationId}:${range.from}:${range.to}`,
    load,
    enabled: hasLocation,
    errorMessage: 'Nije moguce ucitati izvestaj.',
  });

  const rows = report.data ?? [];

  const locationOptions = useMemo<Array<ChipOption<string>>>(
    () =>
      (locations.data ?? []).map((location) => ({
        value: location.id,
        label: location.name,
      })),
    [locations.data]
  );

  const dailyTotals = useMemo(
    () => (tab === 'daily' ? totalDailySales(rows as DailySalesRow[]) : null),
    [tab, rows]
  );

  const itemRevenueTotal = useMemo(
    () =>
      tab === 'by-item'
        ? (rows as SalesByItemRow[]).reduce((sum, row) => sum + row.revenueMinor, 0)
        : 0,
    [tab, rows]
  );

  const employeeRevenueTotal = useMemo(
    () =>
      tab === 'by-employee'
        ? (rows as SalesByEmployeeRow[]).reduce((sum, row) => sum + row.totalCapturedMinor, 0)
        : 0,
    [tab, rows]
  );

  if (locations.loading && !locations.data) {
    return <LoadingState message="Ucitavanje lokacija..." />;
  }

  if (locations.notEntitled) {
    return <NotEntitledState feature="Izveštaji" plan="Starter" />;
  }

  if (!hasLocation) {
    return locations.error ? (
      <ErrorState message={locations.error} onRetry={() => void locations.reload()} />
    ) : (
      <EmptyState
        icon="business-outline"
        title="Nema dostupnih lokacija"
        description="Izvestaji se racunaju po lokaciji. Dodajte lokaciju da biste videli podatke o prodaji."
      />
    );
  }

  return (
    <View style={[styles.container, { backgroundColor: theme.colors.background }]}>
      <View style={styles.filters}>
        <FilterChips groupLabel="Izvestaj" options={TAB_OPTIONS} selected={tab} onSelect={setTab} />
        <FilterChips
          groupLabel="Period"
          options={RANGE_OPTIONS}
          selected={rangeKey}
          onSelect={setRangeKey}
        />
        {locationOptions.length > 1 ? (
          <FilterChips
            groupLabel="Lokacija"
            options={locationOptions}
            selected={effectiveLocationId}
            onSelect={setLocationId}
          />
        ) : null}
      </View>

      <Text style={[styles.rangeText, { color: theme.colors.textSecondary }]}>
        Period: {range.from} - {range.to}
      </Text>

      <DataFreshnessBar lastUpdatedAt={report.lastUpdatedAt} offline={report.offline} />

      {report.loading && !report.data ? (
        <LoadingState message="Ucitavanje izvestaja..." />
      ) : report.notEntitled ? (
        <NotEntitledState feature="Izveštaji" plan="Starter" />
      ) : report.error && !report.data ? (
        <ErrorState message={report.error} onRetry={() => void report.reload()} />
      ) : (
        <FlatList
          data={rows}
          keyExtractor={(_row, index) => `${tab}-${index}`}
          contentContainerStyle={styles.listContent}
          refreshControl={
            <RefreshControl
              refreshing={report.refreshing}
              onRefresh={() => void report.refresh()}
              colors={[theme.colors.primary]}
              tintColor={theme.colors.primary}
            />
          }
          ListHeaderComponent={
            dailyTotals && rows.length > 0 ? (
              <View style={styles.totals}>
                <StatCard
                  label="Ukupan promet"
                  value={formatMinor(dailyTotals.grossRevenueMinor)}
                />
                <StatCard label="Broj racuna" value={String(dailyTotals.orderCount)} />
                <StatCard
                  label="Prosecan racun"
                  value={formatMinor(dailyTotals.averageOrderMinor)}
                />
              </View>
            ) : null
          }
          ListEmptyComponent={
            <EmptyState
              icon="bar-chart-outline"
              title="Nema prodaje u izabranom periodu"
              description="Promenite period ili lokaciju da biste videli podatke."
            />
          }
          renderItem={({ item }) => {
            if (tab === 'daily') {
              const row = item as DailySalesRow;
              return (
                <View
                  style={[
                    styles.row,
                    { backgroundColor: theme.colors.surface, borderColor: theme.colors.border },
                  ]}
                  accessible
                  accessibilityLabel={`${row.businessDate}: promet ${formatMinor(row.grossRevenueMinor)}, ${row.orderCount} racuna.`}
                >
                  <View style={styles.rowMain}>
                    <Text style={[styles.rowTitle, { color: theme.colors.text }]}>
                      {row.businessDate}
                    </Text>
                    <Text style={[styles.rowSub, { color: theme.colors.textSecondary }]}>
                      {row.orderCount} racuna · PDV {formatMinor(row.taxMinor)} · popust{' '}
                      {formatMinor(row.discountMinor)}
                    </Text>
                  </View>
                  <Text style={[styles.rowValue, { color: theme.colors.success }]}>
                    {formatMinor(row.grossRevenueMinor)}
                  </Text>
                </View>
              );
            }

            if (tab === 'by-item') {
              const row = item as SalesByItemRow;
              const share = revenueShare(row.revenueMinor, itemRevenueTotal);
              return (
                <View
                  style={[
                    styles.row,
                    { backgroundColor: theme.colors.surface, borderColor: theme.colors.border },
                  ]}
                  accessible
                  accessibilityLabel={`${row.productName}: ${formatQuantity(row.quantitySold)} komada, promet ${formatMinor(row.revenueMinor)}, ucesce ${formatShare(share)}.`}
                >
                  <View style={styles.rowMain}>
                    <Text style={[styles.rowTitle, { color: theme.colors.text }]}>
                      {row.productName}
                    </Text>
                    <Text style={[styles.rowSub, { color: theme.colors.textSecondary }]}>
                      {formatQuantity(row.quantitySold)} kom · {formatShare(share)} prometa
                    </Text>
                  </View>
                  <Text style={[styles.rowValue, { color: theme.colors.success }]}>
                    {formatMinor(row.revenueMinor)}
                  </Text>
                </View>
              );
            }

            const row = item as SalesByEmployeeRow;
            const share = revenueShare(row.totalCapturedMinor, employeeRevenueTotal);
            return (
              <View
                style={[
                  styles.row,
                  { backgroundColor: theme.colors.surface, borderColor: theme.colors.border },
                ]}
                accessible
                accessibilityLabel={`${row.employeeName}: ${row.transactionCount} transakcija, naplaceno ${formatMinor(row.totalCapturedMinor)}, ucesce ${formatShare(share)}.`}
              >
                <View style={styles.rowMain}>
                  <Text style={[styles.rowTitle, { color: theme.colors.text }]}>
                    {row.employeeName}
                  </Text>
                  <Text style={[styles.rowSub, { color: theme.colors.textSecondary }]}>
                    {row.transactionCount} transakcija · {formatShare(share)} prometa
                  </Text>
                </View>
                <Text style={[styles.rowValue, { color: theme.colors.success }]}>
                  {formatMinor(row.totalCapturedMinor)}
                </Text>
              </View>
            );
          }}
        />
      )}
    </View>
  );
}

const styles = StyleSheet.create({
  container: {
    flex: 1,
  },
  filters: {
    paddingTop: 12,
    gap: 4,
  },
  rangeText: {
    fontSize: 12,
    paddingHorizontal: 16,
    paddingVertical: 8,
  },
  listContent: {
    padding: 16,
    paddingTop: 0,
    paddingBottom: 100,
    gap: 8,
    flexGrow: 1,
  },
  totals: {
    gap: 8,
    marginBottom: 12,
  },
  row: {
    flexDirection: 'row',
    alignItems: 'center',
    borderRadius: 12,
    borderWidth: 1,
    padding: 14,
    gap: 12,
  },
  rowMain: {
    flex: 1,
    gap: 4,
  },
  rowTitle: {
    fontSize: 15,
    fontWeight: '600',
  },
  rowSub: {
    fontSize: 12,
  },
  rowValue: {
    fontSize: 15,
    fontWeight: '700',
  },
});
