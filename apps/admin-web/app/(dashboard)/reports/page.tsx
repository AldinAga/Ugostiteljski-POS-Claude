'use client';

import { useEffect, useMemo, useRef, useState } from 'react';
import { QueryErrorNotice } from '@/components/QueryErrorNotice';
import { useAuthStore } from '@/stores/auth-store';
import {
  useDailySalesReport,
  useEmployeeSalesReport,
  usePaymentsByMethodReport,
  useItemSalesReport,
  useMarginByItemReport,
  usePurchasePriceVarianceReport,
  useLaborSummaryReport,
  useCashSessionsReport,
  useCashTrendReport,
  useKdsPerformanceReport,
  useKdsSlaBreachReport,
  useAnalyticsEmployees,
  useAnalyticsKdsStations,
  useLocations,
  buildAnalyticsExportUrl,
} from '@/hooks';
import { apiClient } from '@/api/client';
import { PERMISSIONS } from '@/lib/permissions';
import DateField from '@/components/DateField';
import PermissionGate, { PermissionRequired } from '@/components/PermissionGate';
import {
  CashVarianceTrendChart,
  DailyRevenueChart,
  MarginTopChart,
} from '@/components/reports/ReportCharts';
import { PaymentsByMethodReport } from '@/components/reports/PaymentsByMethodReport';
import { formatIsoDate, formatMinorAmount, formatShare } from '@/lib/money';
import { CogsMarginPanel } from '@/components/reports/CogsMarginReport';
import { COGS_ENABLED } from '@/lib/cogsFlag';
import { ReceiptDetailSection } from '@/components/reports/ReceiptDetail';
import { PageHeader } from '@/components/PageHeader';
import type { AnalyticsReportType, ReportTab } from '@/types';

const formatMinor = formatMinorAmount;

const formatDateTime = (iso: string) => new Date(iso).toLocaleString('sr-Latn-RS');

function formatSeconds(seconds: number | null | undefined) {
  if (seconds === null || seconds === undefined) return '—';
  return `${Math.round(seconds)}s`;
}

function toIsoDateUtc(date: Date) {
  return date.toISOString().slice(0, 10);
}

/**
 * Poslovni datum "danas" u vremenskoj zoni lokacije, formatiran kao
 * YYYY-MM-DD, koristeći `Intl.DateTimeFormat` (nema `date-fns-tz` u
 * zavisnostima admin-web-a — `date-fns` sam po sebi ne formatira u
 * proizvoljnoj IANA zoni). `formatToParts` se koristi umesto oslanjanja na
 * lokalizovani string format, da izbegnemo nepouzdano parsiranje.
 *
 * `locations.timezone` NIJE validiran kao pravi IANA naziv na write putu —
 * `Intl.DateTimeFormat` baca `RangeError` za nevažeću zonu, pa se ovde hvata
 * i pada nazad na UTC, uz upozorenje u konzoli, umesto da sruši stranicu.
 */
function todayInTimezone(timezone: string | undefined, referenceDate: Date): string {
  if (!timezone) return toIsoDateUtc(referenceDate);
  try {
    const parts = new Intl.DateTimeFormat('en-CA', {
      timeZone: timezone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    }).formatToParts(referenceDate);
    const year = parts.find((p) => p.type === 'year')?.value;
    const month = parts.find((p) => p.type === 'month')?.value;
    const day = parts.find((p) => p.type === 'day')?.value;
    if (!year || !month || !day) return toIsoDateUtc(referenceDate);
    return `${year}-${month}-${day}`;
  } catch (err) {
    // eslint-disable-next-line no-console
    console.warn(
      `Lokacija ima nevažeću vremensku zonu ("${timezone}") — koristim UTC kao rezervu.`,
      err
    );
    return toIsoDateUtc(referenceDate);
  }
}

function addDaysToIsoDate(isoDate: string, days: number): string {
  const date = new Date(`${isoDate}T00:00:00Z`);
  date.setUTCDate(date.getUTCDate() + days);
  return toIsoDateUtc(date);
}

function defaultDateRangeForTimezone(timezone: string | undefined) {
  const to = todayInTimezone(timezone, new Date());
  const from = addDaysToIsoDate(to, -6);
  return { from, to };
}

const ALL_TABS: { key: ReportTab; label: string }[] = [
  { key: 'daily', label: 'Dnevna prodaja' },
  { key: 'by-item', label: 'Po artiklu' },
  { key: 'by-employee', label: 'Po radniku' },
  { key: 'by-method', label: 'Po načinu plaćanja' },
  { key: 'cash', label: 'Gotovinska rekonsilijacija' },
  { key: 'kds', label: 'KDS performanse' },
  { key: 'margin', label: 'Margina i nabavna varijansa' },
  { key: 'cogs', label: 'Marža' },
  { key: 'labor', label: 'Rad (sati, kašnjenje, trošak)' },
];

function formatMinorSigned(minor: number | undefined | null) {
  return `${(minor ?? 0) > 0 ? '+' : ''}${formatMinorAmount(minor)}`;
}

/** null means the figure is not known yet (e.g. an open cash session); never shown as 0,00. */
function formatMinorOrUnknown(minor: number | null | undefined) {
  return minor === null || minor === undefined ? (
    <>
      —<span className="sr-only"> nepoznato</span>
    </>
  ) : (
    formatMinor(minor)
  );
}

function formatMinutesAsHours(minutes: number | undefined | null) {
  return ((minutes ?? 0) / 60).toFixed(1).replace('.', ',');
}

// Every /analytics/* read is behind @RequirePermission('analytics.reports.view')
// server-side; mirror that here so the page states the reason instead of
// rendering empty tables over 403s.
export default function ReportsPage() {
  return (
    <PermissionRequired permission={PERMISSIONS.ANALYTICS_REPORTS_VIEW}>
      <ReportsView />
    </PermissionRequired>
  );
}

function ReportsView() {
  const tenantId = useAuthStore((s) => s.user?.tenantId ?? '');

  const [tab, setTab] = useState<ReportTab>('daily');
  const [locationId, setLocationId] = useState('');
  const [employeeId, setEmployeeId] = useState('');
  const [stationId, setStationId] = useState('');
  const [from, setFrom] = useState('');
  const [to, setTo] = useState('');
  // Da li je trenutni opseg "automatski" (izračunat iz vremenske zone
  // lokacije) ili ga je korisnik ručno izmenio — promena lokacije ponovo
  // računa opseg SAMO dok je u automatskom režimu, da se nikad tiho ne
  // prepiše opseg koji je korisnik namerno izabrao.
  const [isAutomaticRange, setIsAutomaticRange] = useState(true);
  const [exportError, setExportError] = useState<string | null>(null);
  const filtersRef = useRef<HTMLFormElement>(null);

  const enabled = Boolean(tenantId);
  const locationsQuery = useLocations(tenantId, undefined, { enabled });
  const locations = useMemo(() => locationsQuery.data ?? [], [locationsQuery.data]);

  // The cloud-api analytics endpoints require a locationId (@IsUUID(),
  // not optional) — default to the first location once the list loads so
  // reports aren't stuck waiting on a manual selection.
  const effectiveLocationId = locationId || locations[0]?.id || '';
  const hasLocation = Boolean(effectiveLocationId);
  const effectiveLocation = useMemo(
    () => locations.find((l) => l.id === effectiveLocationId),
    [locations, effectiveLocationId]
  );

  // Ne pucaj početni upit pre nego što je prvi lokacijski-svestan opseg
  // razrešen — inače bi prvi zahtev otišao sa UTC nagađanjem, pa se odmah
  // ponovio čim se lokalni opseg izračuna.
  const rangeReady = Boolean(from && to);

  useEffect(() => {
    if (!hasLocation || !isAutomaticRange) return;
    const range = defaultDateRangeForTimezone(effectiveLocation?.timezone);
    setFrom(range.from);
    setTo(range.to);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [effectiveLocationId, isAutomaticRange, effectiveLocation?.timezone]);

  function resetToAutomaticRange() {
    setIsAutomaticRange(true);
    const range = defaultDateRangeForTimezone(effectiveLocation?.timezone);
    setFrom(range.from);
    setTo(range.to);
  }

  function onManualFromChange(value: string) {
    setIsAutomaticRange(false);
    setFrom(value);
  }

  function onManualToChange(value: string) {
    setIsAutomaticRange(false);
    setTo(value);
  }

  const params = { locationId: effectiveLocationId, from, to };
  const cashParams = { ...params, employeeId: employeeId || undefined };
  const kdsParams = { ...params, stationId: stationId || undefined };

  const dailyQuery = useDailySalesReport(tenantId, params, {
    enabled: enabled && hasLocation && rangeReady && tab === 'daily',
  });
  const itemQuery = useItemSalesReport(tenantId, params, {
    enabled: enabled && hasLocation && rangeReady && tab === 'by-item',
  });
  const employeeQuery = useEmployeeSalesReport(tenantId, params, {
    enabled: enabled && hasLocation && rangeReady && tab === 'by-employee',
  });
  const paymentsByMethodQuery = usePaymentsByMethodReport(tenantId, params, {
    enabled: enabled && hasLocation && rangeReady && tab === 'by-method',
  });
  const cashSessionsQuery = useCashSessionsReport(tenantId, cashParams, {
    enabled: enabled && hasLocation && rangeReady && tab === 'cash',
  });
  const cashTrendQuery = useCashTrendReport(tenantId, params, {
    enabled: enabled && hasLocation && rangeReady && tab === 'cash',
  });
  const kdsPerformanceQuery = useKdsPerformanceReport(tenantId, kdsParams, {
    enabled: enabled && hasLocation && rangeReady && tab === 'kds',
  });
  const kdsSlaBreachQuery = useKdsSlaBreachReport(tenantId, kdsParams, {
    enabled: enabled && hasLocation && rangeReady && tab === 'kds',
  });
  const marginQuery = useMarginByItemReport(tenantId, params, {
    enabled: enabled && hasLocation && rangeReady && tab === 'margin',
  });
  const varianceQuery = usePurchasePriceVarianceReport(tenantId, params, {
    enabled: enabled && hasLocation && rangeReady && tab === 'margin',
  });
  const laborQuery = useLaborSummaryReport(
    tenantId,
    { locationId: effectiveLocationId, from, to },
    { enabled: enabled && rangeReady && tab === 'labor' }
  );

  const analyticsEmployeesQuery = useAnalyticsEmployees(tenantId, {
    enabled: enabled && tab === 'cash',
  });
  const analyticsStationsQuery = useAnalyticsKdsStations(tenantId, effectiveLocationId, {
    enabled: enabled && hasLocation && tab === 'kds',
  });

  const dailyRows = dailyQuery.data?.rows ?? [];
  const itemRows = itemQuery.data?.rows ?? [];
  const employeeRows = employeeQuery.data?.rows ?? [];
  const paymentsByMethodRows = paymentsByMethodQuery.data?.rows ?? [];
  const cashSessionRows = cashSessionsQuery.data?.rows ?? [];
  const cashTrendRows = cashTrendQuery.data?.rows ?? [];
  const kdsPerformanceRows = kdsPerformanceQuery.data?.rows ?? [];
  const kdsSlaBreachRows = kdsSlaBreachQuery.data?.rows ?? [];
  const marginRows = marginQuery.data?.rows ?? [];
  const varianceRows = varianceQuery.data?.rows ?? [];
  const laborRows = laborQuery.data?.rows ?? [];
  const analyticsEmployees = analyticsEmployeesQuery.data ?? [];
  const analyticsStations = analyticsStationsQuery.data ?? [];

  async function onExport(report: AnalyticsReportType) {
    if (!hasLocation || !rangeReady || !filtersRef.current?.reportValidity()) return;
    setExportError(null);
    const exportParams =
      report === 'cash-sessions' || report === 'cash-trend'
        ? cashParams
        : report === 'kds-performance' || report === 'kds-sla-breach'
          ? kdsParams
          : params;
    const url = buildAnalyticsExportUrl('', report, exportParams);
    try {
      const blob = await apiClient.getBlob(url);
      const objectUrl = URL.createObjectURL(blob);
      const link = document.createElement('a');
      link.href = objectUrl;
      link.download = `izvjestaj-${report}-${from}-${to}.csv`;
      document.body.appendChild(link);
      link.click();
      link.remove();
      URL.revokeObjectURL(objectUrl);
    } catch (err) {
      setExportError(err instanceof Error ? err.message : 'Izvoz nije uspeo.');
    }
  }

  return (
    <div>
      <PageHeader title="Izveštaji" />

      <form
        ref={filtersRef}
        onSubmit={(event) => event.preventDefault()}
        className="mb-6 flex flex-wrap items-start gap-3 admin-card p-4"
      >
        <div className="flex flex-col">
          <label
            htmlFor="reports-location"
            className="mb-1 text-xs text-gray-500 dark:text-gray-400"
          >
            Lokacija
          </label>
          <select
            id="reports-location"
            value={effectiveLocationId}
            onChange={(e) => setLocationId(e.target.value)}
            className="min-h-11 rounded border px-3 py-2 text-sm dark:border-gray-600 dark:bg-gray-900"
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
          <label htmlFor="reports-from" className="mb-1 text-xs text-gray-500 dark:text-gray-400">
            Od
          </label>
          <DateField id="reports-from" value={from} max={to} onChange={onManualFromChange} />
        </div>
        <div className="flex flex-col">
          <label htmlFor="reports-to" className="mb-1 text-xs text-gray-500 dark:text-gray-400">
            Do
          </label>
          <DateField id="reports-to" value={to} min={from} onChange={onManualToChange} />
        </div>
        <button
          type="button"
          onClick={resetToAutomaticRange}
          className="mt-5 min-h-11 rounded border px-3 py-2 text-sm dark:border-gray-600"
        >
          Poslednjih 7 dana
        </button>
        {tab === 'cash' && (
          <div className="flex flex-col">
            <label
              htmlFor="reports-employee"
              className="mb-1 text-xs text-gray-500 dark:text-gray-400"
            >
              Zaposleni
            </label>
            <select
              id="reports-employee"
              value={employeeId}
              onChange={(e) => setEmployeeId(e.target.value)}
              className="min-h-11 rounded border px-3 py-2 text-sm dark:border-gray-600 dark:bg-gray-900"
            >
              <option value="">Svi</option>
              {analyticsEmployees.map((emp) => (
                <option key={emp.id} value={emp.id}>
                  {emp.name}
                  {!emp.isActive ? ' (neaktivan)' : ''}
                </option>
              ))}
            </select>
          </div>
        )}
        {tab === 'kds' && (
          <div className="flex flex-col">
            <label
              htmlFor="reports-station"
              className="mb-1 text-xs text-gray-500 dark:text-gray-400"
            >
              Stanica
            </label>
            <select
              id="reports-station"
              value={stationId}
              onChange={(e) => setStationId(e.target.value)}
              className="min-h-11 rounded border px-3 py-2 text-sm dark:border-gray-600 dark:bg-gray-900"
            >
              <option value="">Sve</option>
              {analyticsStations.map((station) => (
                <option key={station.id} value={station.id}>
                  {station.name}
                </option>
              ))}
            </select>
          </div>
        )}
      </form>

      <div role="tablist" aria-label="Vrste izveštaja" className="mb-6 flex flex-wrap gap-2">
        {ALL_TABS.filter(({ key }) => key !== 'cogs' || COGS_ENABLED).map(({ key, label }) => (
          <button
            key={key}
            type="button"
            role="tab"
            id={`reports-tab-${key}`}
            aria-selected={tab === key}
            aria-controls={tab === key ? `reports-panel-${key}` : undefined}
            onClick={() => setTab(key)}
            className={`min-h-11 rounded-lg px-3 py-2 text-sm ${
              tab === key
                ? 'bg-primary-500 text-on-primary press'
                : 'bg-white text-gray-700 shadow dark:bg-gray-800 dark:text-gray-200'
            }`}
          >
            {label}
          </button>
        ))}
      </div>

      {exportError && (
        <p role="alert" className="mb-4 text-sm text-red-600 dark:text-red-400">
          {exportError}
        </p>
      )}

      {!hasLocation && !locationsQuery.isLoading && (
        <p className="mb-4 text-sm text-gray-500 dark:text-gray-400">
          Odaberite lokaciju za prikaz izveštaja.
        </p>
      )}

      {tab === 'daily' && (
        <div
          role="tabpanel"
          id="reports-panel-daily"
          aria-labelledby="reports-tab-daily"
          className="admin-card p-4"
        >
          <div className="mb-3 flex items-center justify-between">
            <h2 className="font-semibold text-gray-900 dark:text-white">Dnevna prodaja</h2>
            <PermissionGate permission={PERMISSIONS.ANALYTICS_REPORTS_EXPORT}>
              <button
                type="button"
                disabled={!hasLocation}
                onClick={() => onExport('daily')}
                aria-label="Izvezi CSV: Dnevna prodaja"
                className="min-h-11 rounded border px-3 py-1.5 text-sm disabled:opacity-50 dark:border-gray-600"
              >
                Izvezi CSV
              </button>
            </PermissionGate>
          </div>
          {hasLocation && !dailyQuery.isLoading && !dailyQuery.isError && (
            <DailyRevenueChart rows={dailyRows} />
          )}
          {!hasLocation ? null : dailyQuery.isLoading ? (
            <p role="status" className="py-6 text-center text-gray-600 dark:text-gray-400">
              Učitavanje…
            </p>
          ) : dailyQuery.isError ? (
            <QueryErrorNotice error={dailyQuery.error}>
              <p role="alert" className="py-6 text-center text-red-600 dark:text-red-400">
                Nije moguće učitati izveštaj.
              </p>
            </QueryErrorNotice>
          ) : dailyRows.length === 0 ? (
            <p className="py-6 text-center text-gray-600 dark:text-gray-400">
              Nema podataka za odabrani period.
            </p>
          ) : (
            <div className="overflow-x-auto">
              <table className="min-w-full text-left text-sm">
                <caption className="sr-only">Dnevna prodaja po danima</caption>
                <thead className="border-b border-gray-200 text-gray-600 dark:border-gray-700 dark:text-gray-300">
                  <tr>
                    <th scope="col" className="px-4 py-3">
                      Datum
                    </th>
                    <th scope="col" className="px-4 py-3">
                      Broj narudžbi
                    </th>
                    <th scope="col" className="px-4 py-3">
                      Bruto prihod
                    </th>
                    <th scope="col" className="px-4 py-3">
                      Porez
                    </th>
                    <th scope="col" className="px-4 py-3">
                      Popusti
                    </th>
                    <th scope="col" className="px-4 py-3">
                      Napojnice
                    </th>
                  </tr>
                </thead>
                <tbody>
                  {dailyRows.map((row) => (
                    <tr
                      key={row.businessDate}
                      className="border-b border-gray-100 dark:border-gray-700"
                    >
                      <td className="px-4 py-3">{formatIsoDate(row.businessDate)}</td>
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
        <div
          role="tabpanel"
          id="reports-panel-by-item"
          aria-labelledby="reports-tab-by-item"
          className="admin-card p-4"
        >
          <div className="mb-3 flex items-center justify-between">
            <h2 className="font-semibold text-gray-900 dark:text-white">Prodaja po artiklu</h2>
            <PermissionGate permission={PERMISSIONS.ANALYTICS_REPORTS_EXPORT}>
              <button
                type="button"
                disabled={!hasLocation}
                onClick={() => onExport('by-item')}
                aria-label="Izvezi CSV: Prodaja po artiklu"
                className="min-h-11 rounded border px-3 py-1.5 text-sm disabled:opacity-50 dark:border-gray-600"
              >
                Izvezi CSV
              </button>
            </PermissionGate>
          </div>
          {itemQuery.data?.marginNote && (
            <p className="mb-3 text-xs text-gray-500 dark:text-gray-400">
              {itemQuery.data.marginNote}
            </p>
          )}
          {!hasLocation ? null : itemQuery.isLoading ? (
            <p role="status" className="py-6 text-center text-gray-600 dark:text-gray-400">
              Učitavanje…
            </p>
          ) : itemQuery.isError ? (
            <QueryErrorNotice error={itemQuery.error}>
              <p role="alert" className="py-6 text-center text-red-600 dark:text-red-400">
                Nije moguće učitati izveštaj.
              </p>
            </QueryErrorNotice>
          ) : itemRows.length === 0 ? (
            <p className="py-6 text-center text-gray-600 dark:text-gray-400">
              Nema podataka za odabrani period.
            </p>
          ) : (
            <div className="overflow-x-auto">
              <table className="min-w-full text-left text-sm">
                <caption className="sr-only">Prodaja po artiklu</caption>
                <thead className="border-b border-gray-200 text-gray-600 dark:border-gray-700 dark:text-gray-300">
                  <tr>
                    <th scope="col" className="px-4 py-3">
                      Artikal
                    </th>
                    <th scope="col" className="px-4 py-3">
                      Prodano kom.
                    </th>
                    <th scope="col" className="px-4 py-3">
                      Prihod
                    </th>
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
        <div
          role="tabpanel"
          id="reports-panel-by-employee"
          aria-labelledby="reports-tab-by-employee"
          className="admin-card p-4"
        >
          <div className="mb-3 flex items-center justify-between">
            <h2 className="font-semibold text-gray-900 dark:text-white">Prodaja po radniku</h2>
            <PermissionGate permission={PERMISSIONS.ANALYTICS_REPORTS_EXPORT}>
              <button
                type="button"
                disabled={!hasLocation}
                onClick={() => onExport('by-employee')}
                aria-label="Izvezi CSV: Prodaja po radniku"
                className="min-h-11 rounded border px-3 py-1.5 text-sm disabled:opacity-50 dark:border-gray-600"
              >
                Izvezi CSV
              </button>
            </PermissionGate>
          </div>
          {!hasLocation ? null : employeeQuery.isLoading ? (
            <p role="status" className="py-6 text-center text-gray-600 dark:text-gray-400">
              Učitavanje…
            </p>
          ) : employeeQuery.isError ? (
            <QueryErrorNotice error={employeeQuery.error}>
              <p role="alert" className="py-6 text-center text-red-600 dark:text-red-400">
                Nije moguće učitati izveštaj.
              </p>
            </QueryErrorNotice>
          ) : employeeRows.length === 0 ? (
            <p className="py-6 text-center text-gray-600 dark:text-gray-400">
              Nema podataka za odabrani period.
            </p>
          ) : (
            <div className="overflow-x-auto">
              <table className="min-w-full text-left text-sm">
                <caption className="sr-only">Prodaja po radniku</caption>
                <thead className="border-b border-gray-200 text-gray-600 dark:border-gray-700 dark:text-gray-300">
                  <tr>
                    <th scope="col" className="px-4 py-3">
                      Radnik
                    </th>
                    <th scope="col" className="px-4 py-3">
                      Broj transakcija
                    </th>
                    <th scope="col" className="px-4 py-3">
                      Ukupan iznos
                    </th>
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

      {tab === 'by-method' && (
        <div
          role="tabpanel"
          id="reports-panel-by-method"
          aria-labelledby="reports-tab-by-method"
          className="admin-card p-4"
        >
          <div className="mb-3">
            <h2 className="font-semibold text-gray-900 dark:text-white">
              Naplata po načinu plaćanja
            </h2>
          </div>
          {!hasLocation ? null : paymentsByMethodQuery.isLoading ? (
            <p role="status" className="py-6 text-center text-gray-600 dark:text-gray-400">
              Učitavanje…
            </p>
          ) : paymentsByMethodQuery.isError ? (
            <QueryErrorNotice error={paymentsByMethodQuery.error}>
              <p role="alert" className="py-6 text-center text-red-600 dark:text-red-400">
                Nije moguće učitati izveštaj.
              </p>
            </QueryErrorNotice>
          ) : (
            <PaymentsByMethodReport
              rows={paymentsByMethodRows}
              currency={effectiveLocation?.currency ?? 'RSD'}
            />
          )}
          <ReceiptDetailSection currency={effectiveLocation?.currency ?? 'RSD'} />
        </div>
      )}

      {tab === 'cash' && (
        <div
          role="tabpanel"
          id="reports-panel-cash"
          aria-labelledby="reports-tab-cash"
          className="space-y-6"
        >
          <div className="admin-card p-4">
            <div className="mb-3 flex items-center justify-between">
              <h2 className="font-semibold text-gray-900 dark:text-white">
                Gotovinske sesije (varijansa)
              </h2>
              <PermissionGate permission={PERMISSIONS.ANALYTICS_REPORTS_EXPORT}>
                <button
                  type="button"
                  disabled={!hasLocation}
                  onClick={() => onExport('cash-sessions')}
                  aria-label="Izvezi CSV: Gotovinske sesije"
                  className="min-h-11 rounded border px-3 py-1.5 text-sm disabled:opacity-50 dark:border-gray-600"
                >
                  Izvezi CSV
                </button>
              </PermissionGate>
            </div>
            {!hasLocation ? null : cashSessionsQuery.isLoading ? (
              <p role="status" className="py-6 text-center text-gray-600 dark:text-gray-400">
                Učitavanje…
              </p>
            ) : cashSessionsQuery.isError ? (
              <QueryErrorNotice error={cashSessionsQuery.error}>
                <p role="alert" className="py-6 text-center text-red-600 dark:text-red-400">
                  Nije moguće učitati izveštaj.
                </p>
              </QueryErrorNotice>
            ) : cashSessionRows.length === 0 ? (
              <p className="py-6 text-center text-gray-600 dark:text-gray-400">
                Nema podataka za odabrani period.
              </p>
            ) : (
              <div className="overflow-x-auto">
                <table className="min-w-full text-left text-sm">
                  <caption className="sr-only">Gotovinske sesije i varijansa</caption>
                  <thead className="border-b border-gray-200 text-gray-600 dark:border-gray-700 dark:text-gray-300">
                    <tr>
                      <th scope="col" className="px-4 py-3">
                        Status
                      </th>
                      <th scope="col" className="px-4 py-3">
                        Otvorio
                      </th>
                      <th scope="col" className="px-4 py-3">
                        Zatvorio (poslednji unos)
                      </th>
                      <th scope="col" className="px-4 py-3">
                        Otvoreno
                      </th>
                      <th scope="col" className="px-4 py-3">
                        Zatvoreno
                      </th>
                      <th scope="col" className="px-4 py-3">
                        Početni fond
                      </th>
                      <th scope="col" className="px-4 py-3">
                        Prebrojano
                      </th>
                      <th scope="col" className="px-4 py-3">
                        Očekivano
                      </th>
                      <th scope="col" className="px-4 py-3">
                        Varijansa
                      </th>
                      <th scope="col" className="px-4 py-3">
                        Stanje
                      </th>
                    </tr>
                  </thead>
                  <tbody>
                    {cashSessionRows.map((row) => (
                      <tr
                        key={row.sessionId}
                        className="border-b border-gray-100 dark:border-gray-700"
                      >
                        <td className="px-4 py-3">{row.status}</td>
                        <td className="px-4 py-3">{row.openedByEmployeeName ?? '—'}</td>
                        <td className="px-4 py-3">{row.latestCloseCountByEmployeeName ?? '—'}</td>
                        <td className="px-4 py-3">{formatDateTime(row.openedAt)}</td>
                        <td className="px-4 py-3">
                          {row.closedAt ? formatDateTime(row.closedAt) : '—'}
                        </td>
                        <td className="px-4 py-3">{formatMinor(row.openingFloatMinor)}</td>
                        <td className="px-4 py-3">{formatMinorOrUnknown(row.closingCountMinor)}</td>
                        <td className="px-4 py-3">{formatMinorOrUnknown(row.expectedCashMinor)}</td>
                        <td className="px-4 py-3">{formatMinorOrUnknown(row.varianceMinor)}</td>
                        <td className="px-4 py-3">
                          {row.reconciliationStaleAt ? (
                            <span
                              className="rounded bg-amber-100 px-2 py-1 text-xs font-medium text-amber-800 dark:bg-amber-900 dark:text-amber-200"
                              title={`Promet je evidentiran nakon zatvaranja (${row.reconciliationStaleAt}) — prikazana varijansa više ne odgovara stvarnom stanju.`}
                            >
                              Varijansa zastarela
                            </span>
                          ) : (
                            <span className="text-xs text-gray-600 dark:text-gray-400">—</span>
                          )}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </div>

          <div className="admin-card p-4">
            <div className="mb-3 flex items-center justify-between">
              <h2 className="font-semibold text-gray-900 dark:text-white">
                Dnevni trend varijanse
              </h2>
              <PermissionGate permission={PERMISSIONS.ANALYTICS_REPORTS_EXPORT}>
                <button
                  type="button"
                  disabled={!hasLocation}
                  onClick={() => onExport('cash-trend')}
                  aria-label="Izvezi CSV: Dnevni trend varijanse"
                  className="min-h-11 rounded border px-3 py-1.5 text-sm disabled:opacity-50 dark:border-gray-600"
                >
                  Izvezi CSV
                </button>
              </PermissionGate>
            </div>
            {hasLocation && !cashTrendQuery.isLoading && !cashTrendQuery.isError && (
              <CashVarianceTrendChart rows={cashTrendRows} />
            )}
            {!hasLocation ? null : cashTrendQuery.isLoading ? (
              <p role="status" className="py-6 text-center text-gray-600 dark:text-gray-400">
                Učitavanje…
              </p>
            ) : cashTrendQuery.isError ? (
              <QueryErrorNotice error={cashTrendQuery.error}>
                <p role="alert" className="py-6 text-center text-red-600 dark:text-red-400">
                  Nije moguće učitati izveštaj.
                </p>
              </QueryErrorNotice>
            ) : cashTrendRows.length === 0 ? (
              <p className="py-6 text-center text-gray-600 dark:text-gray-400">
                Nema podataka za odabrani period.
              </p>
            ) : (
              <div className="overflow-x-auto">
                <table className="min-w-full text-left text-sm">
                  <caption className="sr-only">Dnevni trend gotovinske varijanse</caption>
                  <thead className="border-b border-gray-200 text-gray-600 dark:border-gray-700 dark:text-gray-300">
                    <tr>
                      <th scope="col" className="px-4 py-3">
                        Datum
                      </th>
                      <th scope="col" className="px-4 py-3">
                        Broj sesija
                      </th>
                      <th scope="col" className="px-4 py-3">
                        Ukupna varijansa
                      </th>
                      <th scope="col" className="px-4 py-3">
                        Prosečna varijansa
                      </th>
                    </tr>
                  </thead>
                  <tbody>
                    {cashTrendRows.map((row) => (
                      <tr key={row.date} className="border-b border-gray-100 dark:border-gray-700">
                        <td className="px-4 py-3">{formatIsoDate(row.date)}</td>
                        <td className="px-4 py-3">{row.sessionCount}</td>
                        <td className="px-4 py-3">{formatMinor(row.totalVarianceMinor)}</td>
                        <td className="px-4 py-3">{formatMinor(row.avgVarianceMinor)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </div>
        </div>
      )}

      {tab === 'kds' && (
        <div
          role="tabpanel"
          id="reports-panel-kds"
          aria-labelledby="reports-tab-kds"
          className="space-y-6"
        >
          <div className="admin-card p-4">
            <div className="mb-3 flex items-center justify-between">
              <h2 className="font-semibold text-gray-900 dark:text-white">
                KDS performanse (item-level ready-latency)
              </h2>
              <PermissionGate permission={PERMISSIONS.ANALYTICS_REPORTS_EXPORT}>
                <button
                  type="button"
                  disabled={!hasLocation}
                  onClick={() => onExport('kds-performance')}
                  aria-label="Izvezi CSV: KDS performanse"
                  className="min-h-11 rounded border px-3 py-1.5 text-sm disabled:opacity-50 dark:border-gray-600"
                >
                  Izvezi CSV
                </button>
              </PermissionGate>
            </div>
            <p className="mb-3 text-xs text-gray-500 dark:text-gray-400">
              Prosek/medijana meri vreme do spremnosti pojedinačne stavke, ne trajanje celog tiketa.
            </p>
            {!hasLocation ? null : kdsPerformanceQuery.isLoading ? (
              <p role="status" className="py-6 text-center text-gray-600 dark:text-gray-400">
                Učitavanje…
              </p>
            ) : kdsPerformanceQuery.isError ? (
              <QueryErrorNotice error={kdsPerformanceQuery.error}>
                <p role="alert" className="py-6 text-center text-red-600 dark:text-red-400">
                  Nije moguće učitati izveštaj.
                </p>
              </QueryErrorNotice>
            ) : kdsPerformanceRows.length === 0 ? (
              <p className="py-6 text-center text-gray-600 dark:text-gray-400">
                Nema podataka za odabrani period.
              </p>
            ) : (
              <div className="overflow-x-auto">
                <table className="min-w-full text-left text-sm">
                  <caption className="sr-only">KDS performanse po stanicama</caption>
                  <thead className="border-b border-gray-200 text-gray-600 dark:border-gray-700 dark:text-gray-300">
                    <tr>
                      <th scope="col" className="px-4 py-3">
                        Stanica
                      </th>
                      <th scope="col" className="px-4 py-3">
                        Broj tiketa
                      </th>
                      <th scope="col" className="px-4 py-3">
                        Broj stavki
                      </th>
                      <th scope="col" className="px-4 py-3">
                        Prosek (stavka)
                      </th>
                      <th scope="col" className="px-4 py-3">
                        Medijana (stavka)
                      </th>
                      <th scope="col" className="px-4 py-3">
                        P90 (stavka)
                      </th>
                      <th scope="col" className="px-4 py-3">
                        P95 (stavka)
                      </th>
                    </tr>
                  </thead>
                  <tbody>
                    {kdsPerformanceRows.map((row) => (
                      <tr
                        key={row.stationId}
                        className="border-b border-gray-100 dark:border-gray-700"
                      >
                        <td className="px-4 py-3 font-medium text-gray-900 dark:text-white">
                          {row.stationName}
                        </td>
                        <td className="px-4 py-3">{row.ticketCount}</td>
                        <td className="px-4 py-3">{row.ticketItemCount}</td>
                        <td className="px-4 py-3">{formatSeconds(row.avgElapsedSeconds)}</td>
                        <td className="px-4 py-3">{formatSeconds(row.medianElapsedSeconds)}</td>
                        <td className="px-4 py-3">{formatSeconds(row.p90ElapsedSeconds)}</td>
                        <td className="px-4 py-3">{formatSeconds(row.p95ElapsedSeconds)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </div>

          <div className="admin-card p-4">
            <div className="mb-3 flex items-center justify-between">
              <h2 className="font-semibold text-gray-900 dark:text-white">
                SLA breach rate (pod trenutnim podešavanjima stanice)
              </h2>
              <PermissionGate permission={PERMISSIONS.ANALYTICS_REPORTS_EXPORT}>
                <button
                  type="button"
                  disabled={!hasLocation}
                  onClick={() => onExport('kds-sla-breach')}
                  aria-label="Izvezi CSV: SLA prekršaji"
                  className="min-h-11 rounded border px-3 py-1.5 text-sm disabled:opacity-50 dark:border-gray-600"
                >
                  Izvezi CSV
                </button>
              </PermissionGate>
            </div>
            <p className="mb-3 text-xs text-gray-500 dark:text-gray-400">
              Rezultati se mogu razlikovati posle promene SLA podešavanja stanice — nema istorijskog
              snapshot-a politike.
            </p>
            {!hasLocation ? null : kdsSlaBreachQuery.isLoading ? (
              <p role="status" className="py-6 text-center text-gray-600 dark:text-gray-400">
                Učitavanje…
              </p>
            ) : kdsSlaBreachQuery.isError ? (
              <QueryErrorNotice error={kdsSlaBreachQuery.error}>
                <p role="alert" className="py-6 text-center text-red-600 dark:text-red-400">
                  Nije moguće učitati izveštaj.
                </p>
              </QueryErrorNotice>
            ) : kdsSlaBreachRows.length === 0 ? (
              <p className="py-6 text-center text-gray-600 dark:text-gray-400">
                Nema podataka za odabrani period.
              </p>
            ) : (
              <div className="overflow-x-auto">
                <table className="min-w-full text-left text-sm">
                  <caption className="sr-only">SLA prekršaji po stanicama</caption>
                  <thead className="border-b border-gray-200 text-gray-600 dark:border-gray-700 dark:text-gray-300">
                    <tr>
                      <th scope="col" className="px-4 py-3">
                        Stanica
                      </th>
                      <th scope="col" className="px-4 py-3">
                        Broj prekršaja
                      </th>
                      <th scope="col" className="px-4 py-3">
                        Ukupno stavki
                      </th>
                      <th scope="col" className="px-4 py-3">
                        Breach rate
                      </th>
                    </tr>
                  </thead>
                  <tbody>
                    {kdsSlaBreachRows.map((row) => (
                      <tr
                        key={row.stationId}
                        className="border-b border-gray-100 dark:border-gray-700"
                      >
                        <td className="px-4 py-3 font-medium text-gray-900 dark:text-white">
                          {row.stationName}
                        </td>
                        <td className="px-4 py-3">{row.breachCount}</td>
                        <td className="px-4 py-3">{row.totalCount}</td>
                        <td className="px-4 py-3">{formatShare(row.breachRatePercent)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </div>
        </div>
      )}

      {COGS_ENABLED && tab === 'cogs' && (
        <CogsMarginPanel locationId={effectiveLocationId} from={from} to={to} />
      )}

      {tab === 'margin' && (
        <div
          role="tabpanel"
          id="reports-panel-margin"
          aria-labelledby="reports-tab-margin"
          className="space-y-6"
        >
          <div className="admin-card p-4">
            <div className="mb-3 flex items-center justify-between">
              <h2 className="font-semibold text-gray-900 dark:text-white">
                Margina po artiklu (standardni trošak)
              </h2>
            </div>
            {marginQuery.data && (
              <p className="mb-3 text-xs text-gray-500 dark:text-gray-400">
                Poznat trošak: {marginQuery.data.coverage.itemsWithKnownCost} od{' '}
                {marginQuery.data.coverage.itemsWithKnownCost +
                  marginQuery.data.coverage.itemsWithUnknownCost}{' '}
                stavki ({formatMinor(marginQuery.data.coverage.revenueWithKnownCostMinor)} od{' '}
                {formatMinor(marginQuery.data.coverage.totalRevenueMinor)} prometa).
              </p>
            )}
            {hasLocation && !marginQuery.isLoading && !marginQuery.isError && (
              <MarginTopChart rows={marginRows} />
            )}
            {!hasLocation ? null : marginQuery.isLoading ? (
              <p role="status" className="py-6 text-center text-gray-600 dark:text-gray-400">
                Učitavanje…
              </p>
            ) : marginQuery.isError ? (
              <QueryErrorNotice error={marginQuery.error}>
                <p role="alert" className="py-6 text-center text-red-600 dark:text-red-400">
                  Nije moguće učitati izveštaj.
                </p>
              </QueryErrorNotice>
            ) : marginRows.length === 0 ? (
              <p className="py-6 text-center text-gray-600 dark:text-gray-400">
                Nema podataka za odabrani period.
              </p>
            ) : (
              <div className="overflow-x-auto">
                <table className="min-w-full text-left text-sm">
                  <caption className="sr-only">Margina po artiklu</caption>
                  <thead className="border-b border-gray-200 text-gray-600 dark:border-gray-700 dark:text-gray-300">
                    <tr>
                      <th scope="col" className="px-4 py-3">
                        Artikal
                      </th>
                      <th scope="col" className="px-4 py-3">
                        Prodano kom.
                      </th>
                      <th scope="col" className="px-4 py-3">
                        Prihod
                      </th>
                      <th scope="col" className="px-4 py-3">
                        COGS
                      </th>
                      <th scope="col" className="px-4 py-3">
                        Margina
                      </th>
                    </tr>
                  </thead>
                  <tbody>
                    {marginRows.map((row, index) => (
                      <tr
                        key={row.productId ?? `unknown-${index}`}
                        className="border-b border-gray-100 dark:border-gray-700"
                      >
                        <td className="px-4 py-3 font-medium text-gray-900 dark:text-white">
                          {row.productName}
                        </td>
                        <td className="px-4 py-3">{row.quantitySold}</td>
                        <td className="px-4 py-3">{formatMinor(row.revenueMinor)}</td>
                        <td className="px-4 py-3">
                          {row.cogsMinor === null ? (
                            <span
                              className="text-xs text-amber-700 dark:text-amber-400"
                              title={row.missingIngredients?.join(', ')}
                            >
                              nepoznato ({row.costUnknownReason})
                            </span>
                          ) : (
                            formatMinor(row.cogsMinor)
                          )}
                        </td>
                        <td className="px-4 py-3">
                          {row.marginMinor === null ? (
                            formatMinorOrUnknown(null)
                          ) : row.marginMinor < 0 ? (
                            <span className="font-semibold text-red-700 dark:text-red-400">
                              {formatMinor(row.marginMinor)}
                              <span className="sr-only"> (gubitak)</span>
                            </span>
                          ) : (
                            formatMinor(row.marginMinor)
                          )}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </div>

          <div className="admin-card p-4">
            <div className="mb-3 flex items-center justify-between">
              <h2 className="font-semibold text-gray-900 dark:text-white">
                Nabavna varijansa (standardni vs stvarno plaćen trošak)
              </h2>
            </div>
            {!hasLocation ? null : varianceQuery.isLoading ? (
              <p role="status" className="py-6 text-center text-gray-600 dark:text-gray-400">
                Učitavanje…
              </p>
            ) : varianceQuery.isError ? (
              <QueryErrorNotice error={varianceQuery.error}>
                <p role="alert" className="py-6 text-center text-red-600 dark:text-red-400">
                  Nije moguće učitati izveštaj.
                </p>
              </QueryErrorNotice>
            ) : varianceRows.length === 0 ? (
              <p className="py-6 text-center text-gray-600 dark:text-gray-400">
                Nema prijema robe za odabrani period.
              </p>
            ) : (
              <div className="overflow-x-auto">
                <table className="min-w-full text-left text-sm">
                  <caption className="sr-only">Nabavna varijansa po artiklu</caption>
                  <thead className="border-b border-gray-200 text-gray-600 dark:border-gray-700 dark:text-gray-300">
                    <tr>
                      <th scope="col" className="px-4 py-3">
                        Artikal
                      </th>
                      <th scope="col" className="px-4 py-3">
                        Broj prijema
                      </th>
                      <th scope="col" className="px-4 py-3">
                        Primljena količina
                      </th>
                      <th scope="col" className="px-4 py-3">
                        Standardni trošak
                      </th>
                      <th scope="col" className="px-4 py-3">
                        Stvarni trošak
                      </th>
                      <th scope="col" className="px-4 py-3">
                        Varijansa (po jed.)
                      </th>
                      <th scope="col" className="px-4 py-3">
                        Ukupna varijansa
                      </th>
                    </tr>
                  </thead>
                  <tbody>
                    {varianceRows.map((row) => (
                      <tr
                        key={row.inventoryProductId}
                        className="border-b border-gray-100 dark:border-gray-700"
                      >
                        <td className="px-4 py-3 font-medium text-gray-900 dark:text-white">
                          {row.inventoryProductName}
                        </td>
                        <td className="px-4 py-3">{row.receiptsCount}</td>
                        <td className="px-4 py-3">{row.quantityReceived}</td>
                        <td className="px-4 py-3">{formatMinor(row.standardCostMinor)}</td>
                        <td className="px-4 py-3">{formatMinor(row.actualCostMinor)}</td>
                        <td className="px-4 py-3">{formatMinorSigned(row.varianceMinor)}</td>
                        <td className="px-4 py-3">{formatMinorSigned(row.totalVarianceMinor)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </div>
        </div>
      )}

      {tab === 'labor' && (
        <div
          role="tabpanel"
          id="reports-panel-labor"
          aria-labelledby="reports-tab-labor"
          className="admin-card p-4"
        >
          <div className="mb-3 flex items-center justify-between">
            <h2 className="font-semibold text-gray-900 dark:text-white">
              Rad po zaposlenom (sati, kašnjenje, prekovremeni, trošak)
            </h2>
          </div>
          {laborQuery.data && (
            <p className="mb-3 text-xs text-gray-500 dark:text-gray-400">
              Poznata satnica: {laborQuery.data.coverage.employeesWithKnownRate} od{' '}
              {laborQuery.data.coverage.employeesWithKnownRate +
                laborQuery.data.coverage.employeesWithUnknownRate}{' '}
              zaposlenih. Kašnjenje/prekovremeni rad se računaju samo za smene povezane sa
              rasporedom.
            </p>
          )}
          {laborQuery.isLoading ? (
            <p role="status" className="py-6 text-center text-gray-600 dark:text-gray-400">
              Učitavanje…
            </p>
          ) : laborQuery.isError ? (
            <QueryErrorNotice error={laborQuery.error}>
              <p role="alert" className="py-6 text-center text-red-600 dark:text-red-400">
                Nije moguće učitati izveštaj.
              </p>
            </QueryErrorNotice>
          ) : laborRows.length === 0 ? (
            <p className="py-6 text-center text-gray-600 dark:text-gray-400">
              Nema zatvorenih smena u periodu.
            </p>
          ) : (
            <div className="overflow-x-auto">
              <table className="min-w-full text-left text-sm">
                <caption className="sr-only">Rad po zaposlenom</caption>
                <thead className="border-b border-gray-200 text-gray-600 dark:border-gray-700 dark:text-gray-300">
                  <tr>
                    <th scope="col" className="px-4 py-3">
                      Radnik
                    </th>
                    <th scope="col" className="px-4 py-3">
                      Broj smena
                    </th>
                    <th scope="col" className="px-4 py-3">
                      Sati
                    </th>
                    <th scope="col" className="px-4 py-3">
                      Kašnjenje (min)
                    </th>
                    <th scope="col" className="px-4 py-3">
                      Prekovremeni (min)
                    </th>
                    <th scope="col" className="px-4 py-3">
                      Trošak rada
                    </th>
                  </tr>
                </thead>
                <tbody>
                  {laborRows.map((row) => (
                    <tr
                      key={row.employeeId}
                      className="border-b border-gray-100 dark:border-gray-700"
                    >
                      <td className="px-4 py-3 font-medium text-gray-900 dark:text-white">
                        {row.employeeName}
                      </td>
                      <td className="px-4 py-3">
                        {row.shiftsCount} ({row.scheduledShiftsCount} po rasporedu)
                      </td>
                      <td className="px-4 py-3">{formatMinutesAsHours(row.workedMinutes)}</td>
                      <td className="px-4 py-3">{row.lateMinutes.toFixed(0)}</td>
                      <td className="px-4 py-3">{row.overtimeMinutes.toFixed(0)}</td>
                      <td className="px-4 py-3">
                        {row.laborCostMinor === null ? (
                          <span className="text-xs text-amber-700 dark:text-amber-400">
                            nepoznata satnica
                          </span>
                        ) : (
                          formatMinor(row.laborCostMinor)
                        )}
                      </td>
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
