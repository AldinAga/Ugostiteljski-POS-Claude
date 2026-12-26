import React, { useCallback } from 'react';
import { ScrollView, StyleSheet, Text, View } from 'react-native';
import type { NativeStackScreenProps } from '@react-navigation/native-stack';
import { Ionicons } from '@expo/vector-icons';
import { useTheme } from '../stores/ThemeContext';
import { useResource } from '../hooks/useResource';
import { DataFreshnessBar } from '../components/DataFreshnessBar';
import { useBackToTop } from '../components/BackToTop';
import {
  cashApi,
  CashMovement,
  CashSessionSummary,
  summaryLines,
  varianceLabel,
  varianceTone,
} from '../api/cashApi';
import { formatDate, formatMinor, formatTime } from '../utils';
import { MainStackParamList } from '../types';
import { toneColor } from './CashSessionsScreen';

type Props = NativeStackScreenProps<MainStackParamList, 'CashSessionDetail'>;

// cash_movement_type enum values, in the owner's words.
const MOVEMENT_LABELS: Record<string, string> = {
  open_float: 'Početni depozit',
  sale: 'Prodaja',
  refund: 'Povraćaj',
  pay_in: 'Uplata',
  pay_out: 'Isplata',
  tip: 'Bakšiš',
  close_count: 'Prebrojavanje',
  adjustment: 'Korekcija',
};

const fmt = (iso: string | null) => (iso ? formatDate(iso, 'long') : '–');

function Line({ k, v, color }: { k: string; v: string; color?: string }) {
  const { theme } = useTheme();
  return (
    <View style={styles.line} accessible accessibilityLabel={`${k}: ${v}`}>
      <Text style={{ color: theme.colors.textSecondary, flexShrink: 1 }}>{k}</Text>
      {/* The label shrinks/wraps; the value never does (amounts stay on one line). */}
      <Text
        numberOfLines={1}
        style={{
          color: color ?? theme.colors.text,
          fontWeight: '600',
          flexShrink: 0,
          fontVariant: ['tabular-nums'],
        }}
      >
        {v}
      </Text>
    </View>
  );
}

export function CashSessionDetailScreen({ route }: Props) {
  const { theme } = useTheme();
  const { row, locationName } = route.params;
  const load = useCallback(() => cashApi.movements(row.id), [row.id]);
  const movements = useResource<CashMovement[]>({
    key: `cash:movements:${row.id}`,
    load,
    errorMessage: 'Kretanja nisu učitana.',
  });
  const loadSummary = useCallback(() => cashApi.getCashSessionSummary(row.id), [row.id]);
  const summary = useResource<CashSessionSummary>({
    key: `cash:summary:${row.id}`,
    load: loadSummary,
    errorMessage: 'Presek smene nije učitan.',
  });
  const { scrollProps, button } = useBackToTop();
  const tone = varianceTone(row.varianceMinor);
  const color = toneColor(tone, theme);

  return (
    <View style={{ flex: 1, backgroundColor: theme.colors.background }}>
      <ScrollView
        {...scrollProps}
        style={{ backgroundColor: theme.colors.background }}
        contentContainerStyle={styles.content}
      >
        <Text accessibilityRole="header" style={[styles.title, { color: theme.colors.text }]}>
          {locationName}
        </Text>
        <Line k="Status" v={row.open ? 'Otvorena' : 'Zatvorena'} />
        <Line k="Otvorena" v={fmt(row.openedAt)} />
        {!row.open ? <Line k="Zatvorena" v={fmt(row.closedAt)} /> : null}
        {row.openedBy ? <Line k="Otvorio" v={row.openedBy} /> : null}
        {row.closedBy ? <Line k="Prebrojao" v={row.closedBy} /> : null}
        {!row.open ? (
          <View
            style={[
              styles.summary,
              {
                backgroundColor: theme.colors.surface,
                borderColor: tone === 'short' ? theme.colors.error : theme.colors.border,
              },
            ]}
          >
            <Line k="Očekivano" v={formatMinor(row.expectedCashMinor)} />
            <Line k="Prebrojano" v={formatMinor(row.closingCountMinor)} />
            <View style={styles.varianceRow}>
              {tone === 'short' ? <Ionicons name="alert-circle" size={18} color={color} /> : null}
              <View style={{ flex: 1 }}>
                <Line
                  k={varianceLabel(tone)}
                  v={tone === 'unknown' ? '–' : formatMinor(row.varianceMinor)}
                  color={color}
                />
              </View>
            </View>
          </View>
        ) : null}
        <Text accessibilityRole="header" style={[styles.section, { color: theme.colors.text }]}>
          Presek smene
        </Text>
        {summary.notEntitled ? (
          <Text style={{ color: theme.colors.textSecondary }}>
            Nije u vašem paketu. Presek smene nije dostupan.
          </Text>
        ) : summary.error && !summary.data ? (
          <Text
            accessibilityRole="alert"
            accessibilityLiveRegion="polite"
            style={{ color: theme.colors.error }}
          >
            {summary.error}
          </Text>
        ) : summary.loading && !summary.data ? (
          <Text accessibilityLiveRegion="polite" style={{ color: theme.colors.textSecondary }}>
            Učitavanje preseka...
          </Text>
        ) : summary.data ? (
          <View
            style={[
              styles.summary,
              { backgroundColor: theme.colors.surface, borderColor: theme.colors.border },
            ]}
          >
            <DataFreshnessBar lastUpdatedAt={summary.lastUpdatedAt} offline={summary.offline} />
            {summaryLines(summary.data).map((line) => (
              <View key={line.key}>
                <Line k={line.label} v={line.value} />
                {line.hint ? (
                  <Text style={[styles.hint, { color: theme.colors.textSecondary }]}>
                    {line.hint}
                  </Text>
                ) : null}
              </View>
            ))}
          </View>
        ) : null}
        {row.reconciliationStaleAt ? (
          <Text style={{ color: theme.colors.warning }}>
            Usaglašavanje je zastarelo (posle zatvaranja su stigle nove uplate).
          </Text>
        ) : null}
        <Text accessibilityRole="header" style={[styles.section, { color: theme.colors.text }]}>
          Kretanja
        </Text>
        {movements.loading && !movements.data ? (
          <Text accessibilityLiveRegion="polite" style={{ color: theme.colors.textSecondary }}>
            Učitavanje kretanja...
          </Text>
        ) : null}
        {movements.data ? (
          <DataFreshnessBar
            lastUpdatedAt={movements.lastUpdatedAt}
            offline={movements.offline}
            licenceBanner={false}
          />
        ) : null}
        {movements.error ? (
          <Text
            accessibilityRole="alert"
            accessibilityLiveRegion="polite"
            style={{ color: theme.colors.error }}
          >
            {movements.error}
          </Text>
        ) : null}
        {movements.data && movements.data.length === 0 ? (
          <Text style={{ color: theme.colors.textSecondary }}>Nema kretanja.</Text>
        ) : null}
        {(movements.data ?? []).map((m) => (
          <Line
            key={m.id}
            k={`${MOVEMENT_LABELS[m.type] ?? m.type} · ${formatTime(m.createdAt)}${m.note ? ` · ${m.note}` : ''}`}
            v={formatMinor(m.amountMinor)}
          />
        ))}
      </ScrollView>
      {button}
    </View>
  );
}

const styles = StyleSheet.create({
  content: { padding: 16, gap: 10, paddingBottom: 48 },
  title: { fontSize: 22, fontWeight: '700', marginBottom: 6 },
  line: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    minHeight: 32,
    alignItems: 'center',
    gap: 12,
  },
  summary: { borderWidth: 1, borderRadius: 14, padding: 12, gap: 4, marginTop: 6 },
  hint: { fontSize: 12, marginTop: -4, marginBottom: 4 },
  varianceRow: { flexDirection: 'row', alignItems: 'center', gap: 6 },
  section: { fontSize: 16, fontWeight: '700', marginTop: 16 },
});
