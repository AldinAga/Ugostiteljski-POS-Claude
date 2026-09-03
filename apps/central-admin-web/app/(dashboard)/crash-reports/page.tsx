'use client';

import Link from 'next/link';
import { useState } from 'react';
import { CRASH_REPORT_APPS, type CrashReportApp } from '@pos/contracts';
import { useCrashReports } from '@/hooks/useApi';
import { DataErrorState, DataLoadingState } from '@/components/DataState';
import { formatDateTime } from '@/lib/format';

/**
 * Same labels the ingest DTO/contracts use for `crash_reports.app` — no separate
 * "pretty name" map, so a value the UI shows always matches what can be typed
 * into the filter and what the server actually stores.
 */
const APP_LABELS: Record<CrashReportApp, string> = {
  'pos-web': 'POS (web)',
  'kds-web': 'KDS (web)',
  'admin-web': 'Admin (web)',
  'central-admin-web': 'Central Admin (web)',
  'owner-mobile': 'Owner (mobile)',
};

/** `<input type="datetime-local">` has no timezone of its own — treat it as local time. */
function toIsoOrUndefined(localValue: string): string | undefined {
  if (!localValue) return undefined;
  const parsed = new Date(localValue);
  if (Number.isNaN(parsed.getTime())) return undefined;
  return parsed.toISOString();
}

export default function CrashReportsPage() {
  const [app, setApp] = useState<CrashReportApp | ''>('');
  const [fromLocal, setFromLocal] = useState('');
  const [toLocal, setToLocal] = useState('');

  const filters = {
    app: app || undefined,
    from: toIsoOrUndefined(fromLocal),
    to: toIsoOrUndefined(toLocal),
  };

  const {
    data,
    isLoading,
    isError,
    error,
    refetch,
    fetchNextPage,
    hasNextPage,
    isFetchingNextPage,
  } = useCrashReports(filters);

  const rows = data?.pages.flatMap((page) => page.items) ?? [];

  return (
    <div className="space-y-6">
      <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-4">
        <div>
          <h1 className="text-2xl font-bold text-gray-900 dark:text-white">Crash izvještaji</h1>
          <p className="text-gray-500 dark:text-gray-400">
            Greške koje su klijentske aplikacije prijavile serveru
          </p>
        </div>
        <div className="flex flex-wrap gap-2">
          <select
            aria-label="Filter po aplikaciji"
            value={app}
            onChange={(e) => setApp(e.target.value as CrashReportApp | '')}
            className="px-4 py-2 bg-white dark:bg-gray-800 border border-gray-300 dark:border-gray-600 rounded-lg text-sm focus:outline-none focus:ring-2 focus:ring-primary-500"
          >
            <option value="">Sve aplikacije</option>
            {CRASH_REPORT_APPS.map((a) => (
              <option key={a} value={a}>
                {APP_LABELS[a]}
              </option>
            ))}
          </select>
          <label className="flex items-center gap-2 text-sm text-gray-600 dark:text-gray-300">
            Od
            <input
              type="datetime-local"
              aria-label="Period od"
              value={fromLocal}
              onChange={(e) => setFromLocal(e.target.value)}
              className="px-3 py-2 bg-white dark:bg-gray-800 border border-gray-300 dark:border-gray-600 rounded-lg text-sm focus:outline-none focus:ring-2 focus:ring-primary-500"
            />
          </label>
          <label className="flex items-center gap-2 text-sm text-gray-600 dark:text-gray-300">
            Do
            <input
              type="datetime-local"
              aria-label="Period do"
              value={toLocal}
              onChange={(e) => setToLocal(e.target.value)}
              className="px-3 py-2 bg-white dark:bg-gray-800 border border-gray-300 dark:border-gray-600 rounded-lg text-sm focus:outline-none focus:ring-2 focus:ring-primary-500"
            />
          </label>
        </div>
      </div>

      {isLoading ? (
        <DataLoadingState />
      ) : isError ? (
        // A failed fetch must never render as "nema prijavljenih grešaka" — that tells
        // an operator the fleet is healthy when in fact we never heard back from the API.
        <DataErrorState error={error} onRetry={() => refetch()} testId="crash-reports-error" />
      ) : (
        <div className="bg-white dark:bg-gray-800 rounded-lg shadow overflow-hidden">
          <div className="overflow-x-auto">
            <table className="w-full">
              <thead>
                <tr className="bg-gray-50 dark:bg-gray-700/50 text-left text-sm text-gray-500 dark:text-gray-400">
                  <th className="p-4 font-medium">Aplikacija</th>
                  <th className="p-4 font-medium">Verzija</th>
                  <th className="p-4 font-medium">Poruka (poslednja primljena)</th>
                  <th className="p-4 font-medium">Broj prijava</th>
                  <th className="p-4 font-medium">Prvi put primljeno (server)</th>
                  <th className="p-4 font-medium">Poslednji put primljeno (server)</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-gray-200 dark:divide-gray-700">
                {rows.map((r) => (
                  <tr key={r.id} className="hover:bg-gray-50 dark:hover:bg-gray-700/50">
                    <td className="p-4 text-sm text-gray-600 dark:text-gray-300">
                      {APP_LABELS[r.app] ?? r.app}
                    </td>
                    <td className="p-4 text-sm font-mono text-gray-600 dark:text-gray-300">
                      {r.appVersion}
                    </td>
                    <td className="p-4 max-w-md">
                      <Link
                        href={`/dashboard/crash-reports/${r.id}`}
                        className="text-sm text-primary-600 hover:underline break-words"
                      >
                        {r.message}
                      </Link>
                    </td>
                    <td className="p-4 text-sm text-gray-600 dark:text-gray-300">
                      {r.reportCount}
                    </td>
                    <td className="p-4 text-sm text-gray-500 dark:text-gray-400 whitespace-nowrap">
                      {formatDateTime(r.firstReportedAt)}
                    </td>
                    <td className="p-4 text-sm text-gray-500 dark:text-gray-400 whitespace-nowrap">
                      {formatDateTime(r.lastReportedAt)}
                    </td>
                  </tr>
                ))}
                {rows.length === 0 && (
                  <tr>
                    <td
                      colSpan={6}
                      className="px-4 py-12 text-center text-gray-500 dark:text-gray-400"
                    >
                      Nema prijavljenih grešaka
                    </td>
                  </tr>
                )}
              </tbody>
            </table>
          </div>

          {hasNextPage && (
            <div className="p-4 border-t border-gray-200 dark:border-gray-700 flex justify-center">
              <button
                type="button"
                onClick={() => fetchNextPage()}
                disabled={isFetchingNextPage}
                className="px-4 py-2 border border-gray-300 dark:border-gray-600 rounded-lg text-sm font-medium disabled:opacity-50 disabled:cursor-not-allowed"
              >
                {isFetchingNextPage ? 'Učitavanje...' : 'Učitaj još'}
              </button>
            </div>
          )}
        </div>
      )}
    </div>
  );
}
