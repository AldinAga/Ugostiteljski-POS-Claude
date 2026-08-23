'use client';

import { useMemo, useState } from 'react';
import { useAuthStore } from '@/stores/auth-store';
import {
  useDailySalesReport,
  useEmployeeSalesReport,
  useItemSalesReport,
  useLocations,
  buildAnalyticsExportUrl,
} from '@/hooks';
import { getApiUrl } from '@/lib/env';
import { PERMISSIONS } from '@/lib/permissions';
import PermissionGate, { PermissionRequired } from '@/components/PermissionGate';
import type { AnalyticsReportType } from '@/types';

function formatMinor(minor: number | undefined | null) {
  return ((minor ?? 0) / 100).toFixed(2);
}

function toIsoDate(date: Date) {
  return date.toISOString().slice(0, 10);
}

function defaultDateRange() {
  const to = new Date();
  const from = new Date();
  from.setDate(from.getDate() - 6);
  return { from: toIsoDate(from), to: toIsoDate(to) };
}

const TABS: { key: AnalyticsReportType; label: string }[] = [
  { key: 'daily', label: 'Dnevna prodaja' },
  { key: 'by-item', label: 'Po artiklu' },
  { key: 'by-employee', label: 'Po zaposleniku' },
];

// Every /analytics/* read is behind @RequirePermission('analytics.reports.view')
// server-side; mirror that here so the page states the reason instead of
// rendering three empty tables over three 403s.
export default function ReportsPage() {
  return (
    <PermissionRequired permission={PERMISSIONS.ANALYTICS_REPORTS_VIEW}>
      <ReportsView />
    </PermissionRequired>
  );
}

function ReportsView() {
  const tenantId = useAuthStore((s) => s.user?.tenantId ?? '');
  const token = useAuthStore((s) => s.token);
  const initialRange = useMemo(defaultDateRange, []);

  const [tab, setTab] = useState<AnalyticsReportType>('daily');
  const [locationId, setLocationId] = useState('');
  const [from, setFrom] = useState(initialRange.from);
  const [to, setTo] = useState(initialRange.to);
  const [exportError, setExportError] = useState<string | null>(null);

  const enabled = Boolean(tenantId);
  const locationsQuery = useLocations(tenantId, undefined, { enabled });
  const locations = locationsQuery.data ?? [];

  // The cloud-api analytics endpoints require a locationId (@IsUUID(),
  // not optional) — default to the first location once the list loads so
  // reports aren't stuck waiting on a manual selection.
  const effectiveLocationId = locationId || locations[0]?.id || '';
  const hasLocation = Boolean(effectiveLocationId);
  const params = { locationId: effectiveLocationId, from, to };

  const dailyQuery = useDailySalesReport(tenantId, params, {
    enabled: enabled && hasLocation && tab === 'daily',
  });
  const itemQuery = useItemSalesReport(tenantId, params, {
    enabled: enabled && hasLocation && tab === 'by-item',
  });
  const employeeQuery = useEmployeeSalesReport(tenantId, params, {
    enabled: enabled && hasLocation && tab === 'by-employee',
  });

  const dailyRows = dailyQuery.data?.rows ?? [];
  const itemRows = itemQuery.data?.rows ?? [];
  const employeeRows = employeeQuery.data?.rows ?? [];

  async function onExport(report: AnalyticsReportType) {
    if (!hasLocation) return;
    setExportError(null);
    const url = buildAnalyticsExportUrl(getApiUrl(), report, params);
    try {
      const response = await fetch(url, {
        headers: token ? { Authorization: `Bearer ${token}` } : undefined,
      });
      if (!response.ok) {
        throw new Error(`HTTP ${response.status}`);
      }
      const blob = await response.blob();
      const objectUrl = URL.createObjectURL(blob);
      const link = document.createElement('a');
      link.href = objectUrl;
      link.download = `izvjestaj-${report}-${from}-${to}.csv`;
      document.body.appendChild(link);
      link.click();
      link.remove();
      URL.revokeObjectURL(objectUrl);
    } catch (err) {
      setExportError(err instanceof Error ? err.message : 'Izvoz nije uspio.');
    }
  }

  return (
    <div>
      <h1 className="mb-6 text-2xl font-bold text-gray-900 dark:text-white">Izvještaji</h1>

      <div className="mb-6 flex flex-wrap items-end gap-3 rounded-lg bg-white p-4 shadow dark:bg-gray-800">
        <div className="flex flex-col">
          <label className="mb-1 text-xs text-gray-500 dark:text-gray-400">Lokacija</label>
          <select
            value={effectiveLocationId}
            onChange={(e) => setLocationId(e.target.value)}
            className="rounded border px-3 py-2 text-sm dark:border-gray-600 dark:bg-gray-900"
          >
            {locations.length === 0 && <option value="">Nema lokacija</option>}
            {locations.map((location) => (
              <option key={location.id} value={location.id}>
                {location.name}
              </option>
            ))}
          </select>
        </div>
        <div className="flex flex-col">
          <label className="mb-1 text-xs text-gray-500 dark:text-gray-400">Od</label>
          <input
            type="date"
            value={from}
            max={to}
            onChange={(e) => setFrom(e.target.value)}
            className="rounded border px-3 py-2 text-sm dark:border-gray-600 dark:bg-gray-900"
          />
        </div>
        <div className="flex flex-col">
          <label className="mb-1 text-xs text-gray-500 dark:text-gray-400">Do</label>
          <input
            type="date"
            value={to}
            min={from}
            onChange={(e) => setTo(e.target.value)}
            className="rounded border px-3 py-2 text-sm dark:border-gray-600 dark:bg-gray-900"
          />
        </div>
        <button
          type="button"
          onClick={() => {
            const range = defaultDateRange();
            setFrom(range.from);
            setTo(range.to);
          }}
          className="rounded border px-3 py-2 text-sm dark:border-gray-600"
        >
          Zadnjih 7 dana
        </button>
      </div>

      <div className="mb-6 flex flex-wrap gap-2">
        {TABS.map(({ key, label }) => (
          <button
            key={key}
            type="button"
            onClick={() => setTab(key)}
            className={`rounded-lg px-3 py-2 text-sm ${
              tab === key
                ? 'bg-primary-600 text-white'
                : 'bg-white text-gray-700 shadow dark:bg-gray-800 dark:text-gray-200'
            }`}
          >
            {label}
          </button>
        ))}
      </div>

      {exportError && <p className="mb-4 text-sm text-red-600">{exportError}</p>}

      {!hasLocation && !locationsQuery.isLoading && (
        <p className="mb-4 text-sm text-gray-500 dark:text-gray-400">
          Odaberite lokaciju za prikaz izvještaja.
        </p>
      )}

      {tab === 'daily' && (
        <div className="rounded-lg bg-white p-4 shadow dark:bg-gray-800">
          <div className="mb-3 flex items-center justify-between">
            <h2 className="font-semibold text-gray-900 dark:text-white">Dnevna prodaja</h2>
            <PermissionGate permission={PERMISSIONS.ANALYTICS_REPORTS_EXPORT}>
              <button
                type="button"
                disabled={!hasLocation}
                onClick={() => onExport('daily')}
                className="rounded border px-3 py-1.5 text-sm disabled:opacity-50 dark:border-gray-600"
              >
                Izvezi CSV
              </button>
            </PermissionGate>
          </div>
          {!hasLocation ? null : dailyQuery.isLoading ? (
            <p className="py-6 text-center text-gray-500">Učitavanje…</p>
          ) : dailyQuery.isError ? (
            <p className="py-6 text-center text-red-600">Nije moguće učitati izvještaj.</p>
          ) : dailyRows.length === 0 ? (
            <p className="py-6 text-center text-gray-500">Nema podataka za odabrani period.</p>
          ) : (
            <div className="overflow-x-auto">
              <table className="min-w-full text-left text-sm">
                <thead className="border-b border-gray-200 text-gray-500 dark:border-gray-700">
                  <tr>
                    <th className="px-4 py-3">Datum</th>
                    <th className="px-4 py-3">Broj narudžbi</th>
                    <th className="px-4 py-3">Bruto prihod</th>
                    <th className="px-4 py-3">Porez</th>
                    <th className="px-4 py-3">Popusti</th>
                    <th className="px-4 py-3">Napojnice</th>
                  </tr>
                </thead>
                <tbody>
                  {dailyRows.map((row) => (
                    <tr
                      key={row.businessDate}
                      className="border-b border-gray-100 dark:border-gray-700"
                    >
                      <td className="px-4 py-3">{row.businessDate}</td>
                      <td className="px-4 py-3">{row.orderCount}</td>
                      <td className="px-4 py-3">{formatMinor(row.grossRevenueMinor)}</td>
                      <td className="px-4 py-3">{formatMinor(row.taxMinor)}</td>
                      <td className="px-4 py-3">{formatMinor(row.discountMinor)}</td>
                      <td className="px-4 py-3">{formatMinor(row.tipMinor)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </div>
      )}

      {tab === 'by-item' && (
        <div className="rounded-lg bg-white p-4 shadow dark:bg-gray-800">
          <div className="mb-3 flex items-center justify-between">
            <h2 className="font-semibold text-gray-900 dark:text-white">Prodaja po artiklu</h2>
            <PermissionGate permission={PERMISSIONS.ANALYTICS_REPORTS_EXPORT}>
              <button
                type="button"
                disabled={!hasLocation}
                onClick={() => onExport('by-item')}
                className="rounded border px-3 py-1.5 text-sm disabled:opacity-50 dark:border-gray-600"
              >
                Izvezi CSV
              </button>
            </PermissionGate>
          </div>
          {itemQuery.data?.marginNote && (
            <p className="mb-3 text-xs text-gray-400 dark:text-gray-500">
              {itemQuery.data.marginNote}
            </p>
          )}
          {!hasLocation ? null : itemQuery.isLoading ? (
            <p className="py-6 text-center text-gray-500">Učitavanje…</p>
          ) : itemQuery.isError ? (
            <p className="py-6 text-center text-red-600">Nije moguće učitati izvještaj.</p>
          ) : itemRows.length === 0 ? (
            <p className="py-6 text-center text-gray-500">Nema podataka za odabrani period.</p>
          ) : (
            <div className="overflow-x-auto">
              <table className="min-w-full text-left text-sm">
                <thead className="border-b border-gray-200 text-gray-500 dark:border-gray-700">
                  <tr>
                    <th className="px-4 py-3">Artikl</th>
                    <th className="px-4 py-3">Prodano kom.</th>
                    <th className="px-4 py-3">Prihod</th>
                  </tr>
                </thead>
                <tbody>
                  {itemRows.map((row, index) => (
                    <tr
                      key={row.productId ?? `unknown-${index}`}
                      className="border-b border-gray-100 dark:border-gray-700"
                    >
                      <td className="px-4 py-3 font-medium text-gray-900 dark:text-white">
                        {row.productName}
                      </td>
                      <td className="px-4 py-3">{row.quantitySold}</td>
                      <td className="px-4 py-3">{formatMinor(row.revenueMinor)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </div>
      )}

      {tab === 'by-employee' && (
        <div className="rounded-lg bg-white p-4 shadow dark:bg-gray-800">
          <div className="mb-3 flex items-center justify-between">
            <h2 className="font-semibold text-gray-900 dark:text-white">Prodaja po zaposleniku</h2>
            <PermissionGate permission={PERMISSIONS.ANALYTICS_REPORTS_EXPORT}>
              <button
                type="button"
                disabled={!hasLocation}
                onClick={() => onExport('by-employee')}
                className="rounded border px-3 py-1.5 text-sm disabled:opacity-50 dark:border-gray-600"
              >
                Izvezi CSV
              </button>
            </PermissionGate>
          </div>
          {!hasLocation ? null : employeeQuery.isLoading ? (
            <p className="py-6 text-center text-gray-500">Učitavanje…</p>
          ) : employeeQuery.isError ? (
            <p className="py-6 text-center text-red-600">Nije moguće učitati izvještaj.</p>
          ) : employeeRows.length === 0 ? (
            <p className="py-6 text-center text-gray-500">Nema podataka za odabrani period.</p>
          ) : (
            <div className="overflow-x-auto">
              <table className="min-w-full text-left text-sm">
                <thead className="border-b border-gray-200 text-gray-500 dark:border-gray-700">
                  <tr>
                    <th className="px-4 py-3">Zaposlenik</th>
                    <th className="px-4 py-3">Broj transakcija</th>
                    <th className="px-4 py-3">Ukupan iznos</th>
                  </tr>
                </thead>
                <tbody>
                  {employeeRows.map((row, index) => (
                    <tr
                      key={row.employeeId ?? `unknown-${index}`}
                      className="border-b border-gray-100 dark:border-gray-700"
                    >
                      <td className="px-4 py-3 font-medium text-gray-900 dark:text-white">
                        {row.employeeName ?? '—'}
                      </td>
                      <td className="px-4 py-3">{row.transactionCount}</td>
                      <td className="px-4 py-3">{formatMinor(row.totalCapturedMinor)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </div>
      )}
    </div>
  );
}
