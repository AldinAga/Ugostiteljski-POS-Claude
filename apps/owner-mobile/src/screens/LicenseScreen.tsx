import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { View, Text, StyleSheet, ScrollView, RefreshControl } from 'react-native';
import { Ionicons } from '@expo/vector-icons';
import { useTheme } from '../stores/ThemeContext';
import { useBackToTop } from '../components/BackToTop';
import { DataFreshnessBar } from '../components/DataFreshnessBar';
import { LicenceLockBanner } from '../components/LicenceLockBanner';
import { ErrorState, LoadingState } from '../components/ScreenState';
import { useResource } from '../hooks/useResource';
import { licenseApi } from '../api/licenseApi';
import {
  buildLicenseView,
  licenseResourceKey,
  type LicenseStatus,
  toneColorKey,
  type BannerTone,
} from '../utils/license';

/**
 * Read-only licence and subscription view, behind config.features.license. Endpoint contract:
 * docs/owner-mobile-license-backend-needs.md. A failed or empty load says the data is
 * unavailable instead of showing made-up numbers.
 */
export function LicenseScreen() {
  const { theme } = useTheme();
  const { scrollProps, button } = useBackToTop();
  const load = useCallback(() => licenseApi.status(), []);
  const res = useResource<LicenseStatus>({
    key: licenseResourceKey(),
    load,
    errorMessage: 'Podaci o licenci nisu dostupni.',
  });
  // A screen left open must notice time passing (grace end, 7-day cache limit): tick every minute.
  const [now, setNow] = useState(() => new Date());
  useEffect(() => {
    const id = setInterval(() => setNow(new Date()), 60_000);
    return () => clearInterval(id);
  }, []);
  const view = useMemo(
    () =>
      res.data
        ? buildLicenseView(res.data, now, {
            offline: res.offline,
            fetchedAt: res.lastUpdatedAt,
          })
        : null,
    [res.data, res.offline, res.lastUpdatedAt, now]
  );

  const toneColor = (tone: BannerTone) => theme.colors[toneColorKey(tone)];

  // This screen is exempt from the navigator layout (it has its own status banner), so it shows the lock reason itself in every state.
  if (res.loading && !res.data) {
    return (
      <View style={styles.container}>
        <LicenceLockBanner />
        <LoadingState message="Učitavanje licence..." />
      </View>
    );
  }
  if (res.error && !res.data) {
    return <ErrorState message={res.error} onRetry={() => void res.reload()} licenceBanner />;
  }

  return (
    <View style={[styles.container, { backgroundColor: theme.colors.background }]}>
      {/* One alert per state: the lock banner shows only when this screen has no banner of its own. */}
      <DataFreshnessBar
        lastUpdatedAt={res.lastUpdatedAt}
        offline={res.offline}
        licenceBanner={!view?.banner}
      />
      <ScrollView
        {...scrollProps}
        contentContainerStyle={styles.content}
        refreshControl={
          <RefreshControl
            refreshing={res.refreshing}
            onRefresh={() => void res.refresh()}
            colors={[theme.colors.accentText]}
            tintColor={theme.colors.accentText}
          />
        }
      >
        {view ? (
          <>
            {view.banner ? (
              <View
                style={[
                  styles.card,
                  {
                    borderColor: toneColor(view.banner.tone),
                    backgroundColor: theme.colors.surface,
                  },
                ]}
                accessible
                accessibilityRole="alert"
                accessibilityLabel={`${view.banner.title}. ${view.banner.message}`}
              >
                <Ionicons
                  name={view.banner.tone === 'expired' ? 'close-circle-outline' : 'warning-outline'}
                  size={22}
                  color={toneColor(view.banner.tone)}
                />
                <View style={styles.flex}>
                  <Text style={[styles.title, { color: theme.colors.text }]}>
                    {view.banner.title}
                  </Text>
                  <Text style={[styles.body, { color: theme.colors.textSecondary }]}>
                    {view.banner.message}
                  </Text>
                </View>
              </View>
            ) : null}

            <View
              style={[
                styles.card,
                {
                  borderColor: view.unconfirmed ? theme.colors.warning : theme.colors.border,
                  backgroundColor: theme.colors.surface,
                },
              ]}
              accessible
              accessibilityLabel={`Status licence: ${view.statusLabel}.${view.expiryText ? ` ${view.expiryText}.` : ''}`}
            >
              <View style={styles.flex}>
                <Text style={[styles.title, { color: theme.colors.text }]}>{view.statusLabel}</Text>
                {view.expiryText ? (
                  <Text style={[styles.body, { color: theme.colors.textSecondary }]}>
                    {view.expiryText}
                  </Text>
                ) : null}
              </View>
            </View>

            {view.known ? (
              <>
                <Text
                  style={[styles.heading, { color: theme.colors.text }]}
                  accessibilityRole="header"
                >
                  {view.unconfirmed ? 'Aktivni moduli (nepotvrđeno)' : 'Aktivni moduli'}
                </Text>
                {view.modules.length === 0 ? (
                  <Text style={[styles.body, { color: theme.colors.textSecondary }]}>
                    Nema aktivnih modula.
                  </Text>
                ) : (
                  view.modules.map((m) => (
                    <View
                      key={m}
                      style={[
                        styles.row,
                        { borderColor: theme.colors.border, backgroundColor: theme.colors.surface },
                      ]}
                      accessible
                      accessibilityLabel={`Modul ${m}, aktivan${view.unconfirmed ? ' (nepotvrđeno)' : ''}`}
                    >
                      <Text style={[styles.body, { color: theme.colors.text }]}>{m}</Text>
                    </View>
                  ))
                )}
              </>
            ) : null}

            {view.showLimits ? (
              <>
                <Text
                  style={[styles.heading, { color: theme.colors.text }]}
                  accessibilityRole="header"
                >
                  Ograničenja
                </Text>
                {view.limits.length === 0 ? (
                  <Text style={[styles.body, { color: theme.colors.textSecondary }]}>
                    Nema definisanih ograničenja.
                  </Text>
                ) : (
                  view.limits.map((l) => (
                    <View
                      key={l.key}
                      style={[
                        styles.row,
                        { borderColor: theme.colors.border, backgroundColor: theme.colors.surface },
                      ]}
                      accessible
                      accessibilityLabel={`${l.label}: ${l.text}`}
                    >
                      <Text style={[styles.body, { color: theme.colors.text }]}>
                        {l.label}: {l.text}
                      </Text>
                    </View>
                  ))
                )}
              </>
            ) : null}
          </>
        ) : null}
      </ScrollView>
      {button}
    </View>
  );
}

const styles = StyleSheet.create({
  container: { flex: 1 },
  content: { padding: 16, paddingBottom: 100, gap: 8 },
  flex: { flex: 1, gap: 2 },
  card: {
    flexDirection: 'row',
    gap: 10,
    alignItems: 'center',
    borderWidth: 1,
    borderRadius: 12,
    padding: 14,
    minHeight: 44,
  },
  row: { borderWidth: 1, borderRadius: 12, padding: 14, minHeight: 44, justifyContent: 'center' },
  heading: { fontSize: 16, fontWeight: '700', marginTop: 12 },
  title: { fontSize: 16, fontWeight: '700' },
  body: { fontSize: 14 },
});
