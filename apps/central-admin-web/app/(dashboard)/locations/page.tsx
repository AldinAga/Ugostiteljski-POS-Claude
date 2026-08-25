'use client';

import { useLocations } from '@/hooks/useApi';
import { useState } from 'react';
import { Pagination } from '@/components/Pagination';
import { DataErrorState, DataLoadingState } from '@/components/DataState';
import { LIST_PAGE_SIZE } from '@/lib/pagination';
import { formatDateTime } from '@/lib/format';
import { technicalStatusClass, fleetStatusClass } from '@/lib/status-styles';
import { cn } from '@/lib/utils';

function StatusBadge({ status, classes }: { status: string; classes?: string }) {
  return (
    <span
      className={cn(
        'inline-flex items-center px-2.5 py-0.5 rounded-full text-xs font-medium',
        classes
      )}
    >
      {status}
    </span>
  );
}

export default function LocationsPage() {
  const [search, setSearch] = useState('');
  const [page, setPage] = useState(1);
  // `search` goes to GET /central/locations?q= — the match runs in the database over
  // every location, not over the 25 rows this page happens to be holding, so a hit on
  // page 4 is still found from page 1.
  const { data, isLoading, isError, error, isFetching, refetch } = useLocations(
    undefined,
    search || undefined,
    {
      page,
      pageSize: LIST_PAGE_SIZE,
    }
  );

  // A new term is a different result set, so the old page number is meaningless.
  function applySearch(term: string) {
    setSearch(term);
    setPage(1);
  }

  const rows = data?.data ?? [];

  return (
    <div className="space-y-6">
      <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-4">
        <div>
          <h1 className="text-2xl font-bold text-gray-900 dark:text-white">Lokacije</h1>
          <p className="text-gray-500 dark:text-gray-400">Pregled svih lokacija po tenantima</p>
        </div>
        <input
          type="search"
          placeholder="Pretraži lokacije..."
          value={search}
          onChange={(e) => applySearch(e.target.value)}
          className="w-64 px-4 py-2 bg-white dark:bg-gray-800 border border-gray-300 dark:border-gray-600 rounded-lg text-sm focus:outline-none focus:ring-2 focus:ring-primary-500"
        />
      </div>

      {isLoading ? (
        <DataLoadingState />
      ) : isError ? (
        <DataErrorState error={error} onRetry={() => refetch()} testId="locations-error" />
      ) : (
        <div className="bg-white dark:bg-gray-800 rounded-lg shadow overflow-hidden">
          <div className="overflow-x-auto">
            <table className="w-full">
              <thead>
                <tr className="bg-gray-50 dark:bg-gray-700/50 text-left text-sm text-gray-500 dark:text-gray-400">
                  <th className="p-4 font-medium">Lokacija</th>
                  <th className="p-4 font-medium">Tenant</th>
                  <th className="p-4 font-medium">Grad</th>
                  <th className="p-4 font-medium">Tehnički status</th>
                  <th className="p-4 font-medium">Gateway</th>
                  <th className="p-4 font-medium">Kreirano</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-gray-200 dark:divide-gray-700">
                {rows.map((l) => (
                  <tr key={l.id} className="hover:bg-gray-50 dark:hover:bg-gray-700/50">
                    <td className="p-4 font-medium text-gray-900 dark:text-white">
                      {l.displayName}
                    </td>
                    <td className="p-4 text-sm text-gray-600 dark:text-gray-300">
                      {l.tenantName ?? '—'}
                    </td>
                    <td className="p-4 text-sm text-gray-600 dark:text-gray-300">
                      {l.city ?? '—'}
                    </td>
                    <td className="p-4">
                      <StatusBadge
                        status={l.technicalStatus}
                        classes={technicalStatusClass(l.technicalStatus)}
                      />
                    </td>
                    <td className="p-4">
                      {l.gatewayStatus ? (
                        <StatusBadge
                          status={l.gatewayStatus}
                          classes={fleetStatusClass(l.gatewayStatus)}
                        />
                      ) : (
                        <span className="text-sm text-gray-400">—</span>
                      )}
                    </td>
                    <td className="p-4 text-sm text-gray-600 dark:text-gray-300">
                      {formatDateTime(l.createdAt)}
                    </td>
                  </tr>
                ))}
                {rows.length === 0 && (
                  <tr>
                    <td
                      colSpan={6}
                      className="px-4 py-12 text-center text-gray-500 dark:text-gray-400"
                    >
                      Nema pronađenih lokacija
                    </td>
                  </tr>
                )}
              </tbody>
            </table>
          </div>

          {data && (
            <Pagination
              label="Lokacije"
              page={data.page}
              totalPages={data.totalPages}
              total={data.total}
              isFetching={isFetching}
              onPageChange={setPage}
            />
          )}
        </div>
      )}
    </div>
  );
}
