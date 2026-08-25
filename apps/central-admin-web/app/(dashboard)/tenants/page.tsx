'use client';

import { useTenants } from '@/hooks/useApi';
import { useState } from 'react';
import { Pagination } from '@/components/Pagination';
import { DataErrorState, DataLoadingState } from '@/components/DataState';
import { LIST_PAGE_SIZE } from '@/lib/pagination';
import { formatDateTime } from '@/lib/format';
import { subscriptionStatusClass, technicalStatusClass } from '@/lib/status-styles';
import { cn } from '@/lib/utils';
import Link from 'next/link';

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

export default function TenantsPage() {
  const [search, setSearch] = useState('');
  const [page, setPage] = useState(1);
  const { data, isLoading, isError, error, isFetching, refetch } = useTenants(
    search || undefined,
    {
      page,
      pageSize: LIST_PAGE_SIZE,
    }
  );

  // A new search term produces a different result set, so the old page number
  // is meaningless — go back to page 1 instead of asking for, say, page 4 of a
  // one-page result.
  function applySearch(term: string) {
    setSearch(term);
    setPage(1);
  }

  return (
    <div className="space-y-6">
      <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-4">
        <div>
          <h1 className="text-2xl font-bold text-gray-900 dark:text-white">Tenanti</h1>
          <p className="text-gray-500 dark:text-gray-400">
            Upravljanje tenantima i njihovim statusima
          </p>
        </div>
        <div className="flex gap-2">
          <input
            type="search"
            placeholder="Pretraži tenante..."
            value={search}
            onChange={(e) => applySearch(e.target.value)}
            onKeyDown={(e) => e.key === 'Enter' && refetch()}
            className="w-64 px-4 py-2 bg-white dark:bg-gray-800 border border-gray-300 dark:border-gray-600 rounded-lg text-sm focus:outline-none focus:ring-2 focus:ring-primary-500"
          />
          <Link
            href="/dashboard/tenants/new"
            className="px-4 py-2 bg-primary-600 text-white rounded-lg hover:bg-primary-700 transition-colors text-sm font-medium"
          >
            Novi tenant
          </Link>
        </div>
      </div>

      {isLoading ? (
        <DataLoadingState />
      ) : isError ? (
        // Without this branch a failed request fell through to the table and rendered
        // "Nema pronađenih tenanta" — telling the operator no tenants exist when in
        // fact we never heard back from the API.
        <DataErrorState error={error} onRetry={() => refetch()} testId="tenants-error" />
      ) : (
        <div className="bg-white dark:bg-gray-800 rounded-lg shadow overflow-hidden">
          <div className="overflow-x-auto">
            <table className="w-full">
              <thead>
                <tr className="bg-gray-50 dark:bg-gray-700/50 text-left text-sm text-gray-500 dark:text-gray-400">
                  <th className="p-4 font-medium">Tenants</th>
                  <th className="p-4 font-medium">Plan</th>
                  <th className="p-4 font-medium">Lokacije</th>
                  <th className="p-4 font-medium">Uređaji</th>
                  <th className="p-4 font-medium">Subskripcija</th>
                  <th className="p-4 font-medium">Tehnički</th>
                  <th className="p-4 font-medium">Valid until</th>
                  <th className="p-4 font-medium">Akcije</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-gray-200 dark:divide-gray-700">
                {data?.data?.map((t) => (
                  <tr key={t.id} className="hover:bg-gray-50 dark:hover:bg-gray-700/50">
                    <td className="p-4">
                      <Link
                        href={`/dashboard/tenants/${t.id}`}
                        className="font-medium text-gray-900 dark:text-white hover:text-primary-600"
                      >
                        {t.displayName}
                      </Link>
                      <p className="text-xs text-gray-500 dark:text-gray-400">{t.slug}</p>
                      <p className="text-xs text-gray-400 dark:text-gray-500 font-mono">{t.id}</p>
                    </td>
                    <td className="p-4 text-sm text-gray-600 dark:text-gray-300">{t.planName}</td>
                    <td className="p-4 text-sm text-gray-600 dark:text-gray-300">
                      {t.locationCount}
                    </td>
                    <td className="p-4 text-sm text-gray-600 dark:text-gray-300">
                      {t.deviceCount}
                    </td>
                    <td className="p-4">
                      <StatusBadge
                        status={t.subscriptionStatus}
                        classes={subscriptionStatusClass(t.subscriptionStatus)}
                      />
                    </td>
                    <td className="p-4">
                      <StatusBadge
                        status={t.technicalStatus}
                        classes={technicalStatusClass(t.technicalStatus)}
                      />
                    </td>
                    <td className="p-4 text-sm text-gray-600 dark:text-gray-300">
                      {t.validUntil ? formatDateTime(t.validUntil) : '—'}
                    </td>
                    <td className="p-4">
                      <div className="flex items-center gap-2">
                        <Link
                          href={`/dashboard/tenants/${t.id}`}
                          className="text-sm text-primary-600 hover:underline"
                        >
                          Detalji
                        </Link>
                      </div>
                    </td>
                  </tr>
                ))}
                {(!data?.data || data.data.length === 0) && (
                  <tr>
                    <td
                      colSpan={8}
                      className="px-4 py-12 text-center text-gray-500 dark:text-gray-400"
                    >
                      Nema pronađenih tenanta
                    </td>
                  </tr>
                )}
              </tbody>
            </table>
          </div>

          {data && (
            <Pagination
              label="Tenanti"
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
