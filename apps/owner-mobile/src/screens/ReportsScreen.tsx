import React, { useCallback, useMemo, useState } from 'react';
import {
  View,
  Text,
  StyleSheet,
  FlatList,
  RefreshControl,
  TextInput,
  TouchableOpacity,
} from 'react-native';
import { useTheme } from '../stores/ThemeContext';
import { useBackToTop } from '../components/BackToTop';
import { DataFreshnessBar } from '../components/DataFreshnessBar';
import { EmptyState, ErrorState, LoadingState, NotEntitledState } from '../components/ScreenState';
import { FilterChips, ChipOption } from '../components/FilterChips';
import { StatCard } from '../components/StatCard';
import { useResource } from '../hooks/useResource';
import { reportAllKey, reportKey } from '../utils/resourceKeys';
import { useLocationScope } from '../stores/LocationScopeContext';
import { resolveReportLocation } from '../utils/locationScope';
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
import {
  AllLocationsReport,
  buildAllLocationsReport,
  settleLocationReports,
} from '../utils/locationsReport';
import {
  applyLocationView,
  DEFAULT_COMPARISON_VIEW,
  FILTER_OPTIONS,
  isComparisonViewActive,
  LocationComparisonView,
  LocationFilterMode,
  LocationSortKey,
  SORT_KEY_OPTIONS,
  sumVisible,
} from '../utils/locationComparison';
import { MIN_TOUCH_TARGET } from '../utils/contrast';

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
  const { scrollProps, button } = useBackToTop();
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

  const reportLocation = resolveReportLocation(scope, locations);
  const effectiveLocationId = reportLocation?.id ?? '';
  const hasLocation = Boolean(effectiveLocationId);

  const range = useMemo(() => {
    const preset = RANGE_PRESETS.find((entry) => entry.key === rangeKey) ?? RANGE_PRESETS[0];
    return presetRange(preset.days);
  }, [rangeKey]);

  const params = useMemo(
    () => ({ locationId: effectiveLocationId, from: range.from, to: range.to }),
    [effectiveLocationId, range.from, range.to]
  );

  // "Sve lokacije" on the daily tab sums every site instead of silently
  // falling back to the first one. By-item and by-employee still need one
  // location, so those tabs keep the single-location fallback.
  const multi = scope === 'all' && tab === 'daily' && locations.length > 1;
  const locationIdsKey = locations.map((loc) => loc.id).join(',');

  const load = useCallback(async (): Promise<AnyRow[]> => {
    if (tab === 'daily') return (await analyticsApi.salesDaily(params)).rows;
    if (tab === 'by-item') return (await analyticsApi.salesByItem(params)).rows;
    return (await analyticsApi.salesByEmployee(params)).rows;
  }, [tab, params]);

  const loadAll = useCallback(async (): Promise<AllLocationsReport> => {
    // allSettled: one forbidden/offline location must not discard the others.
    const results = await Promise.allSettled(
      locations.map(
        async (loc) => (await analyticsApi.salesDaily({ ...params, locationId: loc.id })).rows
      )
    );
    const { entries, unavailable } = settleLocationReports(locations, results);
    return buildAllLocationsReport(entries, unavailable);
    // locationIdsKey stands in for `locations`, whose identity changes on every context render.
  }, [locationIdsKey, params]);

  const single = useResource<AnyRow[]>({
    key: reportKey(tab, effectiveLocationId, range.from, range.to),
    load,
    enabled: hasLocation && !multi,
    errorMessage: 'Nije moguće učitati izveštaj.',
  });

  const all = useResource<AllLocationsReport>({
    key: reportAllKey(locationIdsKey, range.from, range.to),
    load: loadAll,
    enabled: multi,
    errorMessage: 'Nije moguće učitati izveštaj za sve lokacije.',
  });

  const report = multi ? all : single;
  const rows: AnyRow[] = multi ? (all.data?.days ?? []) : (single.data ?? []);

  const dailyTotals = useMemo(
    () => (tab === 'daily' ? totalDailySales(rows as DailySalesRow[]) : null),
    [tab, rows]
  );
  const comparison = multi ? (all.data?.locations ?? []) : [];
  // Sort/filter view is session-only on purpose: a stale filter hiding locations after a restart would mislead.
  const [view, setView] = useState<LocationComparisonView>(DEFAULT_COMPARISON_VIEW);
  const visibleComparison = useMemo(() => applyLocationView(comparison, view), [comparison, view]);
  const viewActive = isComparisonViewActive(view);
  const visibleSum = useMemo(() => sumVisible(visibleComparison), [visibleComparison]);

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
          <LocationSwitcher reportLocationName={multi ? undefined : reportLocation?.name} />
        </View>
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

      {multi && all.data && all.data.unavailable.length > 0 && (
        <Text style={[styles.rangeText, { color: theme.colors.error }]} accessibilityRole="alert">
          Delimičan zbir: nisu učitane lokacije{' '}
          {all.data.unavailable.map((l) => l.locationName).join(', ')}.
        </Text>
      )}

      <DataFreshnessBar lastUpdatedAt={report.lastUpdatedAt} offline={report.offline} />

      {report.loading && !report.data ? (
        <LoadingState message="Učitavanje izveštaja..." />
      ) : report.notEntitled ? (
        <NotEntitledState feature="Izveštaji" plan="Starter" />
      ) : report.error && !report.data ? (
        <ErrorState
          message={report.error}
          onRetry={() => void report.reload()}
          licenceBanner={false}
        />
      ) : (
        <FlatList
          {...scrollProps}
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
                  stacked
                  label="Ukupan promet"
                  value={formatMinor(dailyTotals.grossRevenueMinor)}
                />
                <StatCard stacked label="Broj računa" value={String(dailyTotals.orderCount)} />
                <StatCard
                  stacked
                  label="Prosečan račun"
                  value={formatMinor(dailyTotals.averageOrderMinor)}
                />
                {comparison.length > 0 && (
                  <View style={styles.comparison} accessibilityLabel="Poređenje lokacija">
                    <Text
                      accessibilityRole="header"
                      style={[styles.comparisonTitle, { color: theme.colors.text }]}
                    >
                      Poređenje lokacija
                    </Text>
                    <TextInput
                      style={[
                        styles.searchInput,
                        {
                          backgroundColor: theme.colors.surface,
                          borderColor: theme.colors.inputBorder,
                          color: theme.colors.text,
                        },
                      ]}
                      accessibilityLabel="Pretraga lokacija po nazivu"
                      placeholder="Pretraži lokacije..."
                      placeholderTextColor={theme.colors.textSecondary}
                      value={view.query}
                      onChangeText={(query) => setView((v) => ({ ...v, query }))}
                      autoCorrect={false}
                      returnKeyType="search"
                    />
                    <FilterChips<LocationFilterMode>
                      groupLabel="Filter lokacija"
                      options={FILTER_OPTIONS}
                      selected={view.filter}
                      onSelect={(filter) => setView((v) => ({ ...v, filter }))}
                    />
                    <FilterChips<LocationSortKey>
                      groupLabel="Sortiranje po"
                      options={SORT_KEY_OPTIONS}
                      selected={view.sortKey}
                      onSelect={(sortKey) => setView((v) => ({ ...v, sortKey }))}
                    />
                    <TouchableOpacity
                      style={[
                        styles.dirButton,
                        {
                          backgroundColor: theme.colors.surface,
                          borderColor: theme.colors.inputBorder,
                        },
                      ]}
                      onPress={() =>
                        setView((v) => ({
                          ...v,
                          direction: v.direction === 'asc' ? 'desc' : 'asc',
                        }))
                      }
                      accessibilityRole="button"
                      accessibilityLabel={
                        view.direction === 'asc'
                          ? 'Redosled: rastuće. Dodirnite za opadajuće'
                          : 'Redosled: opadajuće. Dodirnite za rastuće'
                      }
                    >
                      <Text style={[styles.dirText, { color: theme.colors.text }]}>
                        {view.direction === 'asc' ? '↑ Rastuće' : '↓ Opadajuće'}
                      </Text>
                    </TouchableOpacity>
                    {/* Always mounted: Android only announces changes to a region that already exists. */}
                    <View accessible accessibilityLiveRegion="polite">
                      {viewActive ? (
                        <Text style={[styles.rowSub, { color: theme.colors.textSecondary }]}>
                          Filtrirano: prikazano {visibleComparison.length} od {comparison.length}{' '}
                          lokacija · zbir prikazanih {formatMinor(visibleSum.grossRevenueMinor)},{' '}
                          {visibleSum.orderCount} {accountWord(visibleSum.orderCount)}. Ukupan
                          promet iznad obuhvata sve lokacije.
                        </Text>
                      ) : null}
                    </View>
                    {viewActive && visibleComparison.length === 0 && (
                      <TouchableOpacity
                        style={[styles.dirButton, { borderColor: theme.colors.inputBorder }]}
                        onPress={() => setView(DEFAULT_COMPARISON_VIEW)}
                        accessibilityRole="button"
                        accessibilityLabel="Nijedna lokacija ne odgovara filteru. Dodirnite da obrišete filter"
                      >
                        <Text style={[styles.dirText, { color: theme.colors.text }]}>
                          Nema rezultata · obriši filter
                        </Text>
                      </TouchableOpacity>
                    )}
                    {visibleComparison.map((loc) => (
                      <View
                        key={loc.locationId}
                        style={[
                          styles.row,
                          {
                            backgroundColor: theme.colors.surface,
                            borderColor: theme.colors.border,
                          },
                        ]}
                        accessible
                        accessibilityLabel={`${loc.locationName}: promet ${formatMinor(loc.totals.grossRevenueMinor)}, ${loc.totals.orderCount} ${accountWord(loc.totals.orderCount)}, učešće ${formatShare(loc.share)}.`}
                      >
                        <View style={styles.rowMain}>
                          <Text style={[styles.rowTitle, { color: theme.colors.text }]}>
                            {loc.locationName}
                          </Text>
                          <Text style={[styles.rowSub, { color: theme.colors.textSecondary }]}>
                            {loc.totals.orderCount} {accountWord(loc.totals.orderCount)} · prosek{' '}
                            {formatMinor(loc.totals.averageOrderMinor)} · {formatShare(loc.share)}{' '}
                            prometa
                          </Text>
                        </View>
                        <Text style={[styles.rowValue, { color: theme.colors.success }]}>
                          {formatMinor(loc.totals.grossRevenueMinor)}
                        </Text>
                      </View>
                    ))}
                    <Text
                      accessibilityRole="header"
                      style={[styles.comparisonTitle, { color: theme.colors.text }]}
                    >
                      Po danima
                    </Text>
                  </View>
                )}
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
      {button}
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
  comparison: {
    gap: 8,
    marginTop: 8,
  },
  comparisonTitle: {
    fontSize: 14,
    fontWeight: '700',
    marginTop: 4,
  },
  searchInput: {
    minHeight: MIN_TOUCH_TARGET,
    borderWidth: 1,
    borderRadius: 12,
    paddingHorizontal: 14,
    fontSize: 15,
  },
  dirButton: {
    minHeight: MIN_TOUCH_TARGET,
    alignSelf: 'flex-start',
    justifyContent: 'center',
    borderWidth: 1,
    borderRadius: 18,
    paddingHorizontal: 14,
  },
  dirText: { fontSize: 13, fontWeight: '600' },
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
