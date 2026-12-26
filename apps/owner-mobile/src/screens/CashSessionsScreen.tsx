import React, { useCallback, useMemo } from 'react';
import { View, Text, StyleSheet, FlatList, RefreshControl, Pressable } from 'react-native';
import { useNavigation } from '@react-navigation/native';
import type { NativeStackNavigationProp } from '@react-navigation/native-stack';
import { Ionicons } from '@expo/vector-icons';
import { useTheme } from '../stores/ThemeContext';
import { useBackToTop } from '../components/BackToTop';
import { useLocationScope } from '../stores/LocationScopeContext';
import { useResource } from '../hooks/useResource';
import { cashKey } from '../utils/resourceKeys';
import { LocationSwitcher } from '../components/LocationSwitcher';
import { DataFreshnessBar } from '../components/DataFreshnessBar';
import { EmptyState, ErrorState, LoadingState } from '../components/ScreenState';
import {
  cashApi,
  CashSessionRow,
  lastNDays,
  mergeSessions,
  varianceLabel,
  varianceTone,
  type VarianceTone,
} from '../api/cashApi';
import { classifyApiError } from '../api/apiErrors';
import { formatDate, formatMinor } from '../utils';
import { MainStackParamList, Theme } from '../types';

interface CashData {
  rows: CashSessionRow[];
  /** Location ids whose request failed (shown as a line, not a blank screen). */
  failed: string[];
  /** Closed history is Starter+; on Free only open sessions are listed. */
  historyNotEntitled: boolean;
}

export function toneColor(tone: VarianceTone, theme: Theme): string {
  switch (tone) {
    case 'short':
      return theme.colors.error;
    case 'over':
      return theme.colors.warning;
    case 'exact':
      return theme.colors.success;
    default:
      return theme.colors.textSecondary;
  }
}

const fmtTime = (iso: string | null) => (iso ? formatDate(iso, 'long') : '–');

export function CashSessionsScreen() {
  const { theme } = useTheme();
  const { scrollProps, button } = useBackToTop();
  const navigation = useNavigation<NativeStackNavigationProp<MainStackParamList>>();
  const {
    scope,
    locations,
    locationIdsInScope,
    locationsLoading,
    locationsError,
    reloadLocations,
  } = useLocationScope();
  const range = useMemo(() => lastNDays(7), []);
  const nameOf = useCallback(
    (id: string) => locations.find((l) => l.id === id)?.name ?? 'Lokacija',
    [locations]
  );

  const load = useCallback(async (): Promise<CashData> => {
    const failed: string[] = [];
    let firstFailure: unknown = null;
    let historyNotEntitled = false;
    const perLocation = await Promise.all(
      locationIdsInScope.map(async (id) => {
        const [open, closed] = await Promise.allSettled([
          cashApi.listOpen(id),
          cashApi.listClosed(id, range.from, range.to),
        ]);
        if (open.status === 'rejected') {
          failed.push(id);
          firstFailure ??= open.reason;
        }
        if (closed.status === 'rejected') {
          if (classifyApiError(closed.reason) === 'not_entitled') historyNotEntitled = true;
          else {
            failed.push(id);
            firstFailure ??= closed.reason;
          }
        }
        return {
          open: open.status === 'fulfilled' ? open.value : [],
          closed: closed.status === 'fulfilled' ? closed.value : [],
        };
      })
    );
    // Every location failed: rethrow so useResource shows the error / offline
    // snapshot, instead of an empty list claiming "Nema kasa".
    if (new Set(failed).size === locationIdsInScope.length && firstFailure !== null) {
      throw firstFailure;
    }
    return {
      rows: mergeSessions(
        perLocation.flatMap((p) => p.open),
        perLocation.flatMap((p) => p.closed)
      ),
      failed: [...new Set(failed)],
      historyNotEntitled,
    };
  }, [locationIdsInScope, range]);

  const res = useResource<CashData>({
    key: cashKey(scope, locationIdsInScope.join(','), range.from, range.to),
    load,
    enabled: locationIdsInScope.length > 0,
    errorMessage: 'Nije moguće učitati kase.',
    refreshIntervalMs: 60_000,
  });

  if (locationsLoading && locations.length === 0) return <LoadingState />;
  if (locationsError && locations.length === 0) {
    return <ErrorState message={locationsError} onRetry={() => void reloadLocations()} />;
  }
  if (locations.length === 0) {
    return (
      <EmptyState
        icon="business-outline"
        title="Nema lokacija"
        description="Kase se vode po lokaciji. Dodajte lokaciju u Upravljanju lokalom."
      />
    );
  }
  if (res.loading && !res.data) return <LoadingState message="Učitavanje kasa..." />;
  if (res.error && !res.data) {
    return <ErrorState message={res.error} onRetry={() => void res.reload()} />;
  }

  const data = res.data;
  return (
    <View style={[styles.container, { backgroundColor: theme.colors.background }]}>
      <View style={styles.header}>
        <LocationSwitcher />
      </View>
      <DataFreshnessBar lastUpdatedAt={res.lastUpdatedAt} offline={res.offline} />
      {data?.historyNotEntitled ? (
        <Text style={[styles.note, { color: theme.colors.textSecondary }]}>
          Istorija zatvorenih kasa nije u vašem paketu (Starter i više). Prikazane su samo otvorene
          kase.
        </Text>
      ) : null}
      {data?.failed.length ? (
        <Text style={[styles.note, { color: theme.colors.error }]} accessibilityLiveRegion="polite">
          Nije učitano za: {data.failed.map(nameOf).join(', ')}
        </Text>
      ) : null}
      <FlatList
        {...scrollProps}
        data={data?.rows ?? []}
        keyExtractor={(r) => r.id}
        contentContainerStyle={styles.list}
        refreshControl={
          <RefreshControl
            refreshing={res.refreshing}
            onRefresh={() => void res.refresh()}
            tintColor={theme.colors.accentText}
          />
        }
        ListEmptyComponent={
          <EmptyState
            icon="cash-outline"
            title="Nema kasa"
            description="U poslednjih 7 dana nema otvorenih ni zatvorenih kasa."
          />
        }
        renderItem={({ item }) => {
          const tone = varianceTone(item.varianceMinor);
          const label = varianceLabel(tone);
          const color = toneColor(tone, theme);
          const sign = item.varianceMinor && item.varianceMinor > 0 ? '+' : '';
          return (
            <Pressable
              style={({ pressed }) => [
                styles.card,
                {
                  backgroundColor: theme.colors.surface,
                  borderColor: tone === 'short' ? theme.colors.error : theme.colors.border,
                  opacity: pressed ? 0.85 : 1,
                },
              ]}
              onPress={() =>
                navigation.navigate('CashSessionDetail', {
                  row: item,
                  locationName: nameOf(item.locationId),
                })
              }
              accessibilityRole="button"
              accessibilityLabel={
                item.open
                  ? `Otvorena kasa, ${nameOf(item.locationId)}, od ${fmtTime(item.openedAt)}`
                  : `Zatvorena kasa, ${nameOf(item.locationId)}, ${label} ${formatMinor(item.varianceMinor)}`
              }
            >
              <View style={styles.rowTop}>
                <Text style={[styles.loc, { color: theme.colors.text }]} numberOfLines={1}>
                  {nameOf(item.locationId)}
                </Text>
                <Text
                  style={[
                    styles.badge,
                    { color: item.open ? theme.colors.accentText : theme.colors.textSecondary },
                  ]}
                >
                  {item.open ? 'Otvorena' : 'Zatvorena'}
                </Text>
              </View>
              {item.open ? (
                <Text style={{ color: theme.colors.textSecondary }}>
                  Otvorena {fmtTime(item.openedAt)}
                </Text>
              ) : (
                <>
                  <Text style={{ color: theme.colors.textSecondary }}>
                    Zatvorena {fmtTime(item.closedAt)}
                  </Text>
                  <Text style={{ color: theme.colors.textSecondary }}>
                    Očekivano {formatMinor(item.expectedCashMinor)} · Prebrojano{' '}
                    {formatMinor(item.closingCountMinor)}
                  </Text>
                  <View style={styles.varianceRow}>
                    {tone === 'short' ? (
                      <Ionicons name="alert-circle" size={18} color={color} />
                    ) : null}
                    <Text style={[styles.variance, { color }]}>
                      {label}
                      {tone === 'unknown' ? '' : ` ${sign}${formatMinor(item.varianceMinor)}`}
                    </Text>
                  </View>
                </>
              )}
            </Pressable>
          );
        }}
      />
      {button}
    </View>
  );
}

const styles = StyleSheet.create({
  container: { flex: 1 },
  header: { paddingHorizontal: 16, paddingTop: 12, paddingBottom: 4 },
  note: { paddingHorizontal: 16, paddingVertical: 6, fontSize: 13, lineHeight: 18 },
  list: { padding: 16, gap: 12, paddingBottom: 48 },
  card: { borderWidth: 1, borderRadius: 14, padding: 16, gap: 4, minHeight: 44 },
  rowTop: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center', gap: 8 },
  loc: { fontSize: 16, fontWeight: '600', flexShrink: 1 },
  badge: { fontSize: 13, fontWeight: '600' },
  varianceRow: { flexDirection: 'row', alignItems: 'center', gap: 6, marginTop: 4 },
  variance: { fontSize: 18, fontWeight: '700' },
});
