'use client';

import { licenceErrorText } from '@/lib/licenceError';
import { useMemo, useState } from 'react';
import { QueryErrorNotice } from '@/components/QueryErrorNotice';
import Link from 'next/link';
import { useAuthStore } from '@/stores/auth-store';
import { useDailySalesReport, useEmployees, useItemSalesReport, useLocations } from '@/hooks';
import { PERMISSIONS } from '@/lib/permissions';
import { usePermission } from '@/components/PermissionGate';
import type { DailySalesReportRow } from '@/types';
import { Sparkline } from '@/components/charts/Sparkline';
import { BarChart } from '@/components/charts/BarChart';
import FirstRunCard from '@/components/FirstRunCard';
import { PageHeader } from '@/components/PageHeader';
import { formatIsoDate, formatMoney } from '@/lib/money';

function toIsoDate(date: Date) {
  return date.toISOString().slice(0, 10);
}

function last7Days() {
  const to = new Date();
  const from = new Date();
  from.setDate(from.getDate() - 6);
  return { from: toIsoDate(from), to: toIsoDate(to) };
}

export default function DashboardPage() {
  const user = useAuthStore((s) => s.user);
  const tenantId = user?.tenantId ?? '';
  const permissionsError = useAuthStore((s) => s.permissionsError);

  const canViewReports = usePermission(PERMISSIONS.ANALYTICS_REPORTS_VIEW);
  const canManageUsers = usePermission(PERMISSIONS.TENANCY_USERS_MANAGE);

  const range = useMemo(last7Days, []);
  const [locationId, setLocationId] = useState('');

  const locationsQuery = useLocations(tenantId, undefined, { enabled: Boolean(tenantId) });
  const locations = locationsQuery.data ?? [];
  const activeLocations = locations.filter((location) => location.isActive);

  // AnalyticsRangeDto.locationId is a required UUID, so the dashboard reports
  // on one location at a time — defaulting to the first one available.
  const effectiveLocationId = locationId || activeLocations[0]?.id || locations[0]?.id || '';
  const currency =
    locations.find((location) => location.id === effectiveLocationId)?.currency ?? 'RSD';

  const salesQuery = useDailySalesReport(
    tenantId,
    { locationId: effectiveLocationId, from: range.from, to: range.to },
    { enabled: canViewReports && Boolean(tenantId) && Boolean(effectiveLocationId) }
  );

  const itemsQuery = useItemSalesReport(
    tenantId,
    { locationId: effectiveLocationId, from: range.from, to: range.to },
    { enabled: canViewReports && Boolean(tenantId) && Boolean(effectiveLocationId) }
  );
  const topItems = [...(itemsQuery.data?.rows ?? [])]
    .sort((a, b) => b.revenueMinor - a.revenueMinor)
    .slice(0, 5);

  // GET /employees is behind tenancy.users.manage — don't even issue the
  // request without it, or the headcount tile just renders a 403.
  const employeesQuery = useEmployees({ activeOnly: true }, { enabled: canManageUsers });

  const rows: DailySalesReportRow[] = salesQuery.data?.rows ?? [];
  const today = toIsoDate(new Date());
  const todayRow = rows.find((row) => row.businessDate === today);

  // Days without orders are absent from the report; they are real zeros, not gaps.
  const trend = Array.from({ length: 7 }, (_, i) => {
    const d = new Date();
    d.setDate(d.getDate() - (6 - i));
    const iso = toIsoDate(d);
    const minor = rows.find((row) => row.businessDate === iso)?.grossRevenueMinor ?? 0;
    return { label: formatIsoDate(iso), value: minor, display: formatMoney(minor, currency) };
  });
  const hasSales = rows.some((row) => row.grossRevenueMinor > 0);

  const salesUnavailable = !canViewReports
    ? 'Nemate ovlašćenje analytics.reports.view'
    : !effectiveLocationId
      ? 'Nema lokacije'
      : salesQuery.isError
        ? licenceErrorText(salesQuery.error, 'Greška pri učitavanju')
        : null;

  return (
    <div>
      <PageHeader title={`Dobrodošli, ${user?.name || 'Korisnik'}!`} />

      <FirstRunCard />

      {permissionsError && (
        <p
          role="alert"
          className="mb-4 rounded-lg bg-amber-50 p-3 text-sm text-amber-800 dark:bg-amber-900/30 dark:text-amber-200"
        >
          Ovlašćenja nije bilo moguće učitati ({permissionsError}). Deo sučelja je sakriven dok se
          ne osveže.
        </p>
      )}

      {canViewReports && locations.length > 1 && (
        <div className="mb-6 flex flex-col">
          <label
            htmlFor="dashboard-location"
            className="mb-1 text-xs text-gray-500 dark:text-gray-400"
          >
            Lokacija
          </label>
          <select
            id="dashboard-location"
            value={effectiveLocationId}
            onChange={(event) => setLocationId(event.target.value)}
            className="min-h-11 max-w-xs rounded border px-3 py-2 text-sm dark:border-gray-600 dark:bg-gray-900"
          >
            {locations.map((location) => (
              <option key={location.id} value={location.id}>
                {location.name}
              </option>
            ))}
          </select>
        </div>
      )}

      <div className="mb-8 grid grid-cols-1 gap-6 md:grid-cols-2 lg:grid-cols-4">
        <StatCard
          title="Današnja prodaja"
          loading={salesQuery.isLoading}
          unavailable={salesUnavailable}
          value={formatMoney(todayRow?.grossRevenueMinor ?? 0, currency)}
          hint={`Poslovni dan ${formatIsoDate(today)}`}
        />
        <StatCard
          title="Narudžbe danas"
          loading={salesQuery.isLoading}
          unavailable={salesUnavailable}
          value={String(todayRow?.orderCount ?? 0)}
          hint={`Poslovni dan ${formatIsoDate(today)}`}
        />
        <StatCard
          title="Aktivne lokacije"
          loading={locationsQuery.isLoading}
          unavailable={
            locationsQuery.isError
              ? licenceErrorText(locationsQuery.error, 'Greška pri učitavanju')
              : null
          }
          value={String(activeLocations.length)}
          hint={`Ukupno ${locations.length}`}
        />
        <StatCard
          title="Aktivni zaposlenici"
          loading={employeesQuery.isLoading}
          unavailable={
            !canManageUsers
              ? 'Nemate ovlašćenje tenancy.users.manage'
              : employeesQuery.isError
                ? licenceErrorText(employeesQuery.error, 'Greška pri učitavanju')
                : null
          }
          value={String(employeesQuery.data?.length ?? 0)}
        />
      </div>

      {canViewReports && effectiveLocationId && !salesQuery.isLoading && !salesQuery.isError && (
        <div className="mb-8 grid grid-cols-1 gap-6 lg:grid-cols-2">
          <section className="admin-card p-6" aria-label="Trend prodaje">
            <h2 className="mb-4 text-lg font-semibold text-gray-900 dark:text-white">
              Trend prodaje (7 dana)
            </h2>
            {hasSales ? (
              <Sparkline points={trend} ariaLabel="Bruto prihod po danima" />
            ) : (
              <p className="py-6 text-center text-gray-500 dark:text-gray-400">
                Još nema prodaje za prikaz trenda.
              </p>
            )}
          </section>
          <section className="admin-card p-6" aria-label="Najprodavaniji artikli">
            <h2 className="mb-4 text-lg font-semibold text-gray-900 dark:text-white">
              Najprodavaniji artikli
            </h2>
            {itemsQuery.isLoading ? (
              <p role="status" className="py-6 text-center text-gray-500 dark:text-gray-400">
                Učitavanje…
              </p>
            ) : itemsQuery.isError ? (
              <QueryErrorNotice error={itemsQuery.error}>
                <p role="alert" className="py-6 text-center text-red-600 dark:text-red-400">
                  Nije moguće učitati artikle.
                </p>
              </QueryErrorNotice>
            ) : topItems.length === 0 ? (
              <p className="py-6 text-center text-gray-500 dark:text-gray-400">
                Nema prodatih artikala u zadnjih 7 dana.
              </p>
            ) : (
              <BarChart
                ariaLabel="Prihod po artiklu"
                items={topItems.map((item) => ({
                  label: item.productName,
                  value: item.revenueMinor,
                  display: formatMoney(item.revenueMinor, currency),
                }))}
              />
            )}
          </section>
        </div>
      )}

      <section className="admin-card p-6" aria-label="Prodaja zadnjih 7 dana">
        <div className="mb-4 flex flex-wrap items-center justify-between gap-2">
          <h2 className="text-lg font-semibold text-gray-900 dark:text-white">
            Prodaja zadnjih 7 dana
          </h2>
          {canViewReports && (
            <Link
              href="/reports"
              className="inline-flex min-h-11 items-center text-sm text-primary-600 hover:underline"
            >
              Svi izveštaji
            </Link>
          )}
        </div>

        {!canViewReports ? (
          <p className="py-8 text-center text-gray-500 dark:text-gray-400">
            Za prikaz prodaje potrebno je ovlašćenje <code>analytics.reports.view</code>.
          </p>
        ) : !effectiveLocationId ? (
          <p className="py-8 text-center text-gray-500 dark:text-gray-400">
            {locationsQuery.isLoading ? 'Učitavanje…' : 'Nema lokacija za prikaz prodaje.'}
          </p>
        ) : salesQuery.isLoading ? (
          <p role="status" className="py-8 text-center text-gray-500 dark:text-gray-400">
            Učitavanje…
          </p>
        ) : salesQuery.isError ? (
          <QueryErrorNotice error={salesQuery.error}>
            <p role="alert" className="py-8 text-center text-red-600 dark:text-red-400">
              Nije moguće učitati prodaju
              {salesQuery.error instanceof Error ? `: ${salesQuery.error.message}` : '.'}
            </p>
          </QueryErrorNotice>
        ) : rows.length === 0 ? (
          <p className="py-8 text-center text-gray-500 dark:text-gray-400">
            Nema prodaje u zadnjih 7 dana.
          </p>
        ) : (
          <div className="overflow-x-auto">
            <table className="min-w-full text-left text-sm">
              <caption className="sr-only">
                Dnevna prodaja od {formatIsoDate(range.from)} do {formatIsoDate(range.to)}
              </caption>
              <thead className="border-b border-gray-200 text-gray-500 dark:text-gray-400 dark:border-gray-700">
                <tr>
                  <th scope="col" className="px-4 py-3">
                    Datum
                  </th>
                  <th scope="col" className="px-4 py-3">
                    Narudžbe
                  </th>
                  <th scope="col" className="px-4 py-3">
                    Bruto prihod
                  </th>
                  <th scope="col" className="px-4 py-3">
                    Popusti
                  </th>
                </tr>
              </thead>
              <tbody>
                {rows.map((row) => (
                  <tr
                    key={row.businessDate}
                    className="border-b border-gray-100 dark:border-gray-700"
                  >
                    <td className="px-4 py-3">{formatIsoDate(row.businessDate)}</td>
                    <td className="px-4 py-3">{row.orderCount}</td>
                    <td className="px-4 py-3">{formatMoney(row.grossRevenueMinor, currency)}</td>
                    <td className="px-4 py-3">{formatMoney(row.discountMinor, currency)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>
    </div>
  );
}

function StatCard({
  title,
  value,
  hint,
  loading,
  unavailable,
}: {
  title: string;
  value: string;
  hint?: string;
  loading?: boolean;
  /** Non-null renders the reason instead of a misleading zero. */
  unavailable?: string | null;
}) {
  return (
    <div className="admin-card p-6">
      <p className="mb-1 text-sm text-gray-500 dark:text-gray-400">{title}</p>
      {unavailable ? (
        <p className="text-sm text-gray-500 dark:text-gray-400">{unavailable}</p>
      ) : loading ? (
        <p role="status" className="text-sm text-gray-500 dark:text-gray-400">
          Učitavanje…
        </p>
      ) : (
        <>
          <p className="text-2xl font-bold text-gray-900 dark:text-white">{value}</p>
          {hint && <p className="mt-1 text-xs text-gray-500 dark:text-gray-400">{hint}</p>}
        </>
      )}
    </div>
  );
}
