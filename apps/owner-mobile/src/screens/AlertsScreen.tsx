import React, { useCallback, useMemo, useState } from 'react';
import {
  View,
  Text,
  StyleSheet,
  FlatList,
  TouchableOpacity,
  RefreshControl,
  ActivityIndicator,
} from 'react-native';
import { Ionicons } from '@expo/vector-icons';
import { useTheme } from '../stores/ThemeContext';
import { DataFreshnessBar } from '../components/DataFreshnessBar';
import {
  EmptyState,
  ErrorState,
  InlineErrorBanner,
  LoadingState,
  NotEntitledState,
} from '../components/ScreenState';
import { FilterChips, ChipOption } from '../components/FilterChips';
import { useResource } from '../hooks/useResource';
import { useLocations } from '../hooks/useLocations';
import { usePersistedState } from '../hooks/usePersistedState';
import {
  notificationsApi,
  NotificationFeedItem,
  NotificationSeverity,
  NotificationStatus,
  isUnacknowledged,
  occurrenceLabel,
  severityLabel,
  sortAlerts,
  summarizeAlerts,
} from '../api/notificationsApi';
import { formatDate } from '../utils';

type StatusFilter = 'all' | NotificationStatus;
type SeverityFilter = 'all' | NotificationSeverity;

const STATUS_OPTIONS: Array<ChipOption<StatusFilter>> = [
  { value: 'all', label: 'Sve' },
  { value: 'active', label: 'Aktivne' },
  { value: 'recovered', label: 'Resene' },
];

const SEVERITY_OPTIONS: Array<ChipOption<SeverityFilter>> = [
  { value: 'all', label: 'Sve' },
  { value: 'warning', label: 'Upozorenje+' },
  { value: 'high', label: 'Visoko+' },
  { value: 'critical', label: 'Kriticno' },
];

/**
 * Alerts / notification centre (EPIC-628).
 *
 * Backed by GET /notifications and PATCH /notifications/:deliveryId/ack — the
 * only two notification routes an owner needs, both verified against
 * apps/cloud-api/src/modules/notifications/notifications.controller.ts.
 *
 * The engine models three things this screen deliberately surfaces rather than
 * flattening away: `severity`, the `occurrenceCount` dedup counter (one row
 * can stand for N repeats of the same condition — Phase 6 §25), and the
 * recovered state with its `recoveredAt` (§27 recovery notifications).
 */
export function AlertsScreen() {
  const { theme } = useTheme();
  // Persisted across restarts: an owner who always looks at one location and
  // only cares about active criticals should not re-pick that every cold start.
  const [statusFilter, setStatusFilter] = usePersistedState<StatusFilter>(
    'alerts.status',
    'all',
    STATUS_OPTIONS.map((o) => o.value)
  );
  const [severityFilter, setSeverityFilter] = usePersistedState<SeverityFilter>(
    'alerts.severity',
    'all',
    SEVERITY_OPTIONS.map((o) => o.value)
  );
  // No `allowed` list here: the valid location ids are only known once the
  // location list loads, and a stored id that no longer exists simply yields an
  // empty feed rather than a broken screen.
  const [locationFilter, setLocationFilter] = usePersistedState<string>('alerts.location', 'all');
  const [acknowledging, setAcknowledging] = useState<string | null>(null);
  const [ackError, setAckError] = useState<string | null>(null);
  const [ackedIds, setAckedIds] = useState<string[]>([]);

  const locations = useLocations();

  const query = useMemo(
    () => ({
      status: statusFilter === 'all' ? undefined : statusFilter,
      minSeverity: severityFilter === 'all' ? undefined : severityFilter,
      locationId: locationFilter === 'all' ? undefined : locationFilter,
    }),
    [statusFilter, severityFilter, locationFilter]
  );

  // GET /notifications returns a paged envelope, not a bare array — unwrap to
  // items here so the rest of the screen keeps working on a plain list.
  const load = useCallback(
    () => notificationsApi.list(query).then((page) => page.items ?? []),
    [query]
  );

  const feed = useResource<NotificationFeedItem[]>({
    key: `notifications:${statusFilter}:${severityFilter}:${locationFilter}`,
    load,
    errorMessage: 'Nije moguce ucitati obavestenja.',
  });

  const items = useMemo(() => sortAlerts(feed.data ?? []), [feed.data]);
  const summary = useMemo(() => summarizeAlerts(items), [items]);

  const locationOptions = useMemo<Array<ChipOption<string>>>(
    () => [
      { value: 'all', label: 'Sve lokacije' },
      ...(locations.data ?? []).map((location) => ({
        value: location.id,
        label: location.name,
      })),
    ],
    [locations.data]
  );

  const onAcknowledge = useCallback(async (item: NotificationFeedItem) => {
    setAcknowledging(item.deliveryId);
    setAckError(null);
    try {
      await notificationsApi.acknowledge(item.deliveryId);
      // Optimistic local mark — the feed is re-sorted server-side on the next
      // refresh, and re-fetching the whole list for one ack would fight the
      // user's scroll position.
      setAckedIds((prev) => (prev.includes(item.deliveryId) ? prev : [...prev, item.deliveryId]));
    } catch {
      setAckError('Potvrda obavestenja nije uspela. Pokusajte ponovo.');
    } finally {
      setAcknowledging(null);
    }
  }, []);

  const severityColor = (severity: NotificationSeverity) => {
    switch (severity) {
      case 'critical':
        return theme.colors.error;
      case 'high':
        return theme.colors.warning;
      case 'warning':
        return theme.colors.secondary;
      case 'info':
      default:
        return theme.colors.textSecondary;
    }
  };

  if (feed.loading && !feed.data) {
    return <LoadingState message="Ucitavanje obavestenja..." />;
  }

  if (feed.notEntitled) {
    return <NotEntitledState feature="Upozorenja" plan="Starter" />;
  }

  if (feed.error && !feed.data) {
    return <ErrorState message={feed.error} onRetry={() => void feed.reload()} />;
  }

  return (
    <View style={[styles.container, { backgroundColor: theme.colors.background }]}>
      <View style={styles.filters}>
        <FilterChips
          groupLabel="Status"
          options={STATUS_OPTIONS}
          selected={statusFilter}
          onSelect={setStatusFilter}
        />
        <FilterChips
          groupLabel="Ozbiljnost"
          options={SEVERITY_OPTIONS}
          selected={severityFilter}
          onSelect={setSeverityFilter}
        />
        {locationOptions.length > 1 ? (
          <FilterChips
            groupLabel="Lokacija"
            options={locationOptions}
            selected={locationFilter}
            onSelect={setLocationFilter}
          />
        ) : null}
      </View>

      <DataFreshnessBar lastUpdatedAt={feed.lastUpdatedAt} offline={feed.offline} />

      {ackError ? <InlineErrorBanner message={ackError} /> : null}

      {items.length > 0 ? (
        <View
          style={styles.summaryRow}
          accessible
          accessibilityLabel={`Ukupno ${summary.total} obavestenja, ${summary.active} aktivnih, ${summary.unacknowledged} nepotvrdjenih, ${summary.critical} kriticnih.`}
        >
          <Text style={[styles.summaryText, { color: theme.colors.textSecondary }]}>
            {summary.active} aktivnih · {summary.recovered} resenih · {summary.critical} kriticnih
          </Text>
        </View>
      ) : null}

      <FlatList
        data={items}
        keyExtractor={(item) => item.deliveryId}
        contentContainerStyle={styles.listContent}
        refreshControl={
          <RefreshControl
            refreshing={feed.refreshing}
            onRefresh={() => void feed.refresh()}
            colors={[theme.colors.primary]}
            tintColor={theme.colors.primary}
          />
        }
        ListEmptyComponent={
          <EmptyState
            icon="notifications-off-outline"
            title="Nema obavestenja"
            description={
              statusFilter === 'all' && severityFilter === 'all' && locationFilter === 'all'
                ? 'Sistem jos nije prijavio nijedno upozorenje. Ovde ce se pojaviti niske zalihe, kasnjenja u kuhinji, nabavka i razlike u kasi.'
                : 'Nijedno obavestenje ne odgovara izabranim filterima.'
            }
          />
        }
        renderItem={({ item }) => {
          const color = severityColor(item.severity);
          const repeats = occurrenceLabel(item.occurrenceCount);
          const acked = ackedIds.includes(item.deliveryId) || !isUnacknowledged(item);
          const isRecovered = item.status === 'recovered';

          return (
            <View
              style={[
                styles.card,
                { backgroundColor: theme.colors.surface, borderColor: theme.colors.border },
              ]}
            >
              <View style={styles.cardHeader}>
                <View style={[styles.severityBadge, { backgroundColor: color + '20' }]}>
                  <Text style={[styles.severityText, { color }]}>
                    {severityLabel(item.severity)}
                  </Text>
                </View>
                {isRecovered ? (
                  <View
                    style={[styles.severityBadge, { backgroundColor: theme.colors.success + '20' }]}
                  >
                    <Text style={[styles.severityText, { color: theme.colors.success }]}>
                      Reseno
                    </Text>
                  </View>
                ) : null}
                {repeats ? (
                  <View style={[styles.severityBadge, { backgroundColor: theme.colors.border }]}>
                    <Text style={[styles.severityText, { color: theme.colors.textSecondary }]}>
                      {repeats}
                    </Text>
                  </View>
                ) : null}
                {!acked ? <View style={[styles.unreadDot, { backgroundColor: color }]} /> : null}
              </View>

              <Text style={[styles.title, { color: theme.colors.text }]}>{item.title}</Text>
              {item.body ? (
                <Text style={[styles.body, { color: theme.colors.textSecondary }]}>
                  {item.body}
                </Text>
              ) : null}

              <Text style={[styles.meta, { color: theme.colors.textSecondary }]}>
                {item.eventType}
              </Text>
              <Text style={[styles.meta, { color: theme.colors.textSecondary }]}>
                Prvi put: {formatDate(item.firstDetectedAt, 'long')}
              </Text>
              <Text style={[styles.meta, { color: theme.colors.textSecondary }]}>
                Poslednji put: {formatDate(item.lastDetectedAt, 'long')}
              </Text>
              {isRecovered && item.recoveredAt ? (
                <Text style={[styles.meta, { color: theme.colors.success }]}>
                  Reseno: {formatDate(item.recoveredAt, 'long')}
                </Text>
              ) : null}

              {!acked ? (
                <TouchableOpacity
                  style={[styles.ackButton, { borderColor: theme.colors.primary }]}
                  onPress={() => void onAcknowledge(item)}
                  disabled={acknowledging === item.deliveryId}
                  accessibilityRole="button"
                  accessibilityLabel={`Potvrdi obavestenje: ${item.title}`}
                  accessibilityHint="Oznacava obavestenje kao procitano"
                  accessibilityState={{ disabled: acknowledging === item.deliveryId }}
                >
                  {acknowledging === item.deliveryId ? (
                    <ActivityIndicator size="small" color={theme.colors.primary} />
                  ) : (
                    <>
                      <Ionicons name="checkmark" size={16} color={theme.colors.primary} />
                      <Text style={[styles.ackButtonText, { color: theme.colors.primary }]}>
                        Potvrdi
                      </Text>
                    </>
                  )}
                </TouchableOpacity>
              ) : (
                <Text
                  style={[styles.ackedText, { color: theme.colors.textSecondary }]}
                  accessibilityLabel="Obavestenje je potvrdjeno"
                >
                  Potvrdjeno
                </Text>
              )}
            </View>
          );
        }}
      />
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
    paddingBottom: 8,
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
    alignItems: 'center',
    gap: 8,
    marginBottom: 4,
    flexWrap: 'wrap',
  },
  severityBadge: {
    paddingHorizontal: 10,
    paddingVertical: 4,
    borderRadius: 20,
  },
  severityText: {
    fontSize: 11,
    fontWeight: '700',
    textTransform: 'uppercase',
  },
  unreadDot: {
    width: 8,
    height: 8,
    borderRadius: 4,
  },
  title: {
    fontSize: 16,
    fontWeight: '600',
  },
  body: {
    fontSize: 14,
    lineHeight: 20,
    marginBottom: 4,
  },
  meta: {
    fontSize: 11,
  },
  ackButton: {
    marginTop: 12,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 6,
    minHeight: 44,
    borderRadius: 8,
    borderWidth: 1,
  },
  ackButtonText: {
    fontSize: 14,
    fontWeight: '600',
  },
  ackedText: {
    marginTop: 12,
    fontSize: 12,
    fontStyle: 'italic',
  },
});
