import React, { useCallback, useMemo } from 'react';
import { View, Text, StyleSheet, FlatList, RefreshControl } from 'react-native';
import { useTheme } from '../stores/ThemeContext';
import { DataFreshnessBar } from '../components/DataFreshnessBar';
import { EmptyState, ErrorState, LoadingState, NotEntitledState } from '../components/ScreenState';
import { FilterChips, ChipOption } from '../components/FilterChips';
import { StatCard } from '../components/StatCard';
import { useResource } from '../hooks/useResource';
import { useLocationScope } from '../stores/LocationScopeContext';
import { LocationSwitcher } from '../components/LocationSwitcher';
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
import { accountWord, formatIsoDay, formatMinor, formatQuantity } from '../utils';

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
  const { scope, locations, locationsLoading, locationsError, reloadLocations } =
    useLocationScope();

  // The analytics endpoints require a locationId, so "Sve lokacije" falls back
  // to the first location (captioned below) rather than an empty screen — the
  // same fallback admin-web's Reports page makes.
  const effectiveLocationId = scope === 'all' ? (locations[0]?.id ?? '') : scope;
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
    errorMessage: 'Nije moguće učitati izveštaj.',
  });

  const rows = report.data ?? [];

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

  if (locationsLoading && locations.length === 0) {
    return <LoadingState message="Učitavanje lokacija..." />;
  }

  if (!hasLocation) {
    return locationsError ? (
      <ErrorState message={locationsError} onRetry={() => void reloadLocations()} />
    ) : (
      <EmptyState
        icon="business-outline"
        title="Nema dostupnih lokacija"
        description="Izveštaji se računaju po lokaciji. Dodajte lokaciju da biste videli podatke o prodaji."
      />
    );
  }

  return (
    <View style={[styles.container, { backgroundColor: theme.colors.background }]}>
      <View style={styles.filters}>
        <View style={styles.switcher}>
          <LocationSwitcher />
        </View>
        {scope === 'all' && locations.length > 1 ? (
          <Text style={[styles.rangeText, { color: theme.colors.textSecondary }]}>
            Izveštaj za: {locations[0]?.name}
          </Text>
        ) : null}
        <FilterChips groupLabel="Izveštaj" options={TAB_OPTIONS} selected={tab} onSelect={setTab} />
        <FilterChips
          groupLabel="Period"
          options={RANGE_OPTIONS}
          selected={rangeKey}
          onSelect={setRangeKey}
        />
      </View>

      <Text style={[styles.rangeText, { color: theme.colors.textSecondary }]}>
        Period: {formatIsoDay(range.from)} – {formatIsoDay(range.to)}
      </Text>

      <DataFreshnessBar lastUpdatedAt={report.lastUpdatedAt} offline={report.offline} />

      {report.loading && !report.data ? (
        <LoadingState message="Učitavanje izveštaja..." />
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
              colors={[theme.colors.accentText]}
              tintColor={theme.colors.accentText}
            />
          }
          ListHeaderComponent={
            dailyTotals && rows.length > 0 ? (
              <View style={styles.totals}>
                <StatCard
                  label="Ukupan promet"
                  value={formatMinor(dailyTotals.grossRevenueMinor)}
                />
                <StatCard label="Broj računa" value={String(dailyTotals.orderCount)} />
                <StatCard
                  label="Prosečan račun"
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
                  accessibilityLabel={`${formatIsoDay(row.businessDate)}: promet ${formatMinor(row.grossRevenueMinor)}, ${row.orderCount} ${accountWord(row.orderCount)}.`}
                >
                  <View style={styles.rowMain}>
                    <Text style={[styles.rowTitle, { color: theme.colors.text }]}>
                      {formatIsoDay(row.businessDate)}
                    </Text>
                    <Text style={[styles.rowSub, { color: theme.colors.textSecondary }]}>
                      {row.orderCount} {accountWord(row.orderCount)} · PDV{' '}
                      {formatMinor(row.taxMinor)} · popust {formatMinor(row.discountMinor)}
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
                  accessibilityLabel={`${row.productName}: ${formatQuantity(row.quantitySold)} komada, promet ${formatMinor(row.revenueMinor)}, učešće ${formatShare(share)}.`}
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
                accessibilityLabel={`${row.employeeName}: ${row.transactionCount} transakcija, naplaćeno ${formatMinor(row.totalCapturedMinor)}, učešće ${formatShare(share)}.`}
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
  // Pill sits on the page gutter; the chip scrollers below pad inside their own content.
  switcher: { paddingHorizontal: 16 },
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
