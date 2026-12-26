import React, { useCallback, useMemo } from 'react';
import { View, Text, StyleSheet, FlatList, RefreshControl } from 'react-native';
import { Ionicons } from '@expo/vector-icons';
import { useTheme } from '../stores/ThemeContext';
import { useBackToTop } from '../components/BackToTop';
import { DataFreshnessBar } from '../components/DataFreshnessBar';
import { EmptyState, ErrorState, LoadingState, NotEntitledState } from '../components/ScreenState';
import { FilterChips, ChipOption } from '../components/FilterChips';
import { LocationSwitcher } from '../components/LocationSwitcher';
import { useResource } from '../hooks/useResource';
import { usePersistedState } from '../hooks/usePersistedState';
import { useLocationScope } from '../stores/LocationScopeContext';
import { resolveReportLocation } from '../utils/locationScope';
import { RANGE_PRESETS, RangePresetKey, presetRange } from '../api/analyticsApi';
import { cogsMarginApi, CogsGroupBy, CogsMarginReport } from '../api/cogsMarginApi';
import { buildMarginView, cogsResourceKey, MarginRowView, MarginView } from '../utils/cogsMargin';
import { formatIsoDay } from '../utils';

const GROUP_OPTIONS: Array<ChipOption<CogsGroupBy>> = [
  { value: 'product', label: 'Po artiklu' },
  { value: 'period', label: 'Po danu' },
];
const RANGE_OPTIONS: Array<ChipOption<RangePresetKey>> = RANGE_PRESETS.map((p) => ({
  value: p.key,
  label: p.label,
}));

/**
 * Margin from the immutable COGS snapshot (GET /analytics/cogs-margin), behind
 * config.features.cogsMargin. Never shows an unknown cost as zero: the view model
 * (utils/cogsMargin.ts) keeps nulls as "–" and flags estimates.
 */
export function CogsMarginScreen() {
  const { theme } = useTheme();
  const { scrollProps, button } = useBackToTop();
  const [groupBy, setGroupBy] = usePersistedState<CogsGroupBy>('cogs.groupBy', 'product', [
    'product',
    'period',
  ]);
  const [rangeKey, setRangeKey] = usePersistedState<RangePresetKey>(
    'cogs.range',
    '7d',
    RANGE_PRESETS.map((p) => p.key)
  );
  const { scope, locations, locationsLoading, locationsError, reloadLocations } =
    useLocationScope();
  const reportLocation = resolveReportLocation(scope, locations);
  const locationId = reportLocation?.id ?? '';

  const range = useMemo(() => {
    const preset = RANGE_PRESETS.find((p) => p.key === rangeKey) ?? RANGE_PRESETS[0];
    return presetRange(preset.days);
  }, [rangeKey]);

  const load = useCallback(
    () => cogsMarginApi.report({ locationId, from: range.from, to: range.to, groupBy }),
    [locationId, range.from, range.to, groupBy]
  );
  const report = useResource<CogsMarginReport>({
    key: cogsResourceKey(groupBy, locationId, range.from, range.to),
    load,
    enabled: Boolean(locationId),
    errorMessage: 'Nije moguće učitati maržu.',
  });

  const view: MarginView | null = useMemo(
    () => (report.data ? buildMarginView(report.data) : null),
    [report.data]
  );

  if (locationsLoading && locations.length === 0) {
    return <LoadingState message="Učitavanje lokacija..." />;
  }
  if (!locationId) {
    return locationsError ? (
      <ErrorState message={locationsError} onRetry={() => void reloadLocations()} />
    ) : (
      <EmptyState
        icon="business-outline"
        title="Nema dostupnih lokacija"
        description="Marža se računa po lokaciji."
      />
    );
  }

  const header = (
    <View>
      <Text style={[styles.caption, { color: theme.colors.textSecondary }]}>
        Period: {formatIsoDay(range.from)} – {formatIsoDay(range.to)}
      </Text>
      {view && view.noRecipeItems > 0 ? (
        <View
          style={[
            styles.warn,
            { borderColor: theme.colors.warning, backgroundColor: theme.colors.surface },
          ]}
          accessible
          accessibilityRole="alert"
          accessibilityLabel={`Upozorenje: ${view.noRecipeItems} stavki prodato bez normativa. Za njih marža nije poznata.`}
        >
          <Ionicons name="warning-outline" size={20} color={theme.colors.warning} />
          <Text style={[styles.warnText, { color: theme.colors.text }]}>
            {view.noRecipeItems} stavki prodato bez normativa (receptura). Za njih marža nije
            poznata i nije uračunata.
          </Text>
        </View>
      ) : null}
      {view && view.kind === 'data'
        ? view.gaps
            .filter((g) => g.status !== 'no_recipe')
            .map((g) => (
              <Text key={g.status} style={[styles.caption, { color: theme.colors.textSecondary }]}>
                {g.label}: {g.items} stavki, promet {g.revenue} (bez marže)
              </Text>
            ))
        : null}
      {view
        ? view.notes.map((n) => (
            <Text key={n} style={[styles.caption, { color: theme.colors.textSecondary }]}>
              {n}
            </Text>
          ))
        : null}
    </View>
  );

  const renderRow = ({ item }: { item: MarginRowView }) => (
    <View
      style={[
        styles.row,
        { backgroundColor: theme.colors.surface, borderColor: theme.colors.border },
      ]}
      accessible
      accessibilityLabel={item.a11yLabel}
    >
      <View style={styles.rowTop}>
        <Text style={[styles.title, { color: theme.colors.text }]} numberOfLines={2}>
          {item.label}
        </Text>
        <Text style={[styles.value, { color: theme.colors.text }]}>
          {item.margin ?? 'Nepoznato'}
          {item.margin && item.estimated ? ' (procena)' : ''}
        </Text>
      </View>
      <Text style={[styles.caption, { color: theme.colors.textSecondary }]}>
        Promet {item.revenue}
        {item.marginPct ? ` · marža ${item.marginPct}${item.estimated ? ' (procena)' : ''}` : ''}
        {' · '}
        {item.statusLabel}
      </Text>
      {item.partialNote ? (
        <Text style={[styles.caption, { color: theme.colors.textSecondary }]}>
          {item.partialNote}
        </Text>
      ) : null}
    </View>
  );

  return (
    <View style={[styles.container, { backgroundColor: theme.colors.background }]}>
      <View style={styles.filters}>
        <View style={styles.switcher}>
          <LocationSwitcher reportLocationName={reportLocation?.name} />
        </View>
        <FilterChips
          groupLabel="Grupisanje"
          options={GROUP_OPTIONS}
          selected={groupBy}
          onSelect={setGroupBy}
        />
        <FilterChips
          groupLabel="Period"
          options={RANGE_OPTIONS}
          selected={rangeKey}
          onSelect={setRangeKey}
        />
      </View>
      <DataFreshnessBar lastUpdatedAt={report.lastUpdatedAt} offline={report.offline} />

      {report.loading && !report.data ? (
        <LoadingState message="Učitavanje marže..." />
      ) : report.notEntitled ? (
        <NotEntitledState feature="Analitika" plan="Pro" />
      ) : report.error && !report.data ? (
        <ErrorState
          message={report.error}
          onRetry={() => void report.reload()}
          licenceBanner={false}
        />
      ) : (
        <FlatList
          {...scrollProps}
          data={view && view.kind === 'data' ? view.rows : []}
          keyExtractor={(r) => r.key}
          contentContainerStyle={styles.listContent}
          ListHeaderComponent={header}
          refreshControl={
            <RefreshControl
              refreshing={report.refreshing}
              onRefresh={() => void report.refresh()}
              colors={[theme.colors.accentText]}
              tintColor={theme.colors.accentText}
            />
          }
          ListEmptyComponent={
            view && view.kind === 'no-costs' ? (
              <EmptyState
                icon="document-text-outline"
                title="Nema normativa za prodate artikle"
                description="Dok artikli nemaju recepturu, marža se ne može izračunati. Dodajte normative u administraciji."
              />
            ) : (
              <EmptyState
                icon="bar-chart-outline"
                title="Nema prodaje u izabranom periodu"
                description="Promenite period ili lokaciju."
              />
            )
          }
          renderItem={renderRow}
        />
      )}
      {button}
    </View>
  );
}

const styles = StyleSheet.create({
  container: { flex: 1 },
  filters: { paddingTop: 12, gap: 4 },
  switcher: { paddingHorizontal: 16 },
  listContent: { padding: 16, paddingBottom: 100, gap: 8, flexGrow: 1 },
  caption: { fontSize: 12, paddingVertical: 4 },
  warn: {
    flexDirection: 'row',
    gap: 10,
    alignItems: 'center',
    borderWidth: 1,
    borderRadius: 12,
    padding: 12,
    marginVertical: 8,
  },
  warnText: { flex: 1, fontSize: 14 },
  row: { borderRadius: 12, borderWidth: 1, padding: 14, gap: 4, minHeight: 44 },
  rowTop: { flexDirection: 'row', justifyContent: 'space-between', gap: 12 },
  title: { flex: 1, fontSize: 15, fontWeight: '600' },
  value: { fontSize: 15, fontWeight: '700' },
});
