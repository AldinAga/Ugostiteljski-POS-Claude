'use client';

import { useSubscriptions } from '@/hooks/useApi';
import { useState } from 'react';
import { Pagination } from '@/components/Pagination';
import { DataErrorState, DataLoadingState } from '@/components/DataState';
import { LIST_PAGE_SIZE } from '@/lib/pagination';
import { formatDateTime } from '@/lib/format';
import { subscriptionStatusClass } from '@/lib/status-styles';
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

export default function SubscriptionsPage() {
  const [search, setSearch] = useState('');
  const [page, setPage] = useState(1);
  const { data, isLoading, isError, error, isFetching, refetch } = useSubscriptions({
    page,
    pageSize: LIST_PAGE_SIZE,
  });

  const filtered =
    data?.data?.filter(
      (s) =>
        s.tenantName?.toLowerCase().includes(search.toLowerCase()) ||
        s.planName?.toLowerCase().includes(search.toLowerCase())
    ) ?? [];

  return (
    <div className="space-y-6">
      <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-4">
        <div>
          <h1 className="text-2xl font-bold text-gray-900 dark:text-white">Pretplate</h1>
          <p className="text-gray-500 dark:text-gray-400">
            Upravljanje statusom pretplata i periodima naplate
          </p>
        </div>
        <input
          type="search"
          placeholder="Pretraži pretplate..."
          value={search}
          onChange={(e) => setSearch(e.target.value)}
          className="w-64 px-4 py-2 bg-white dark:bg-gray-800 border border-gray-300 dark:border-gray-600 rounded-lg text-sm focus:outline-none focus:ring-2 focus:ring-primary-500"
        />
      </div>

      {isLoading ? (
        <DataLoadingState />
      ) : isError ? (
        <DataErrorState error={error} onRetry={() => refetch()} testId="subscriptions-error" />
      ) : (
        <div className="bg-white dark:bg-gray-800 rounded-lg shadow overflow-hidden">
          <div className="overflow-x-auto">
            <table className="w-full">
              <thead>
                <tr className="bg-gray-50 dark:bg-gray-700/50 text-left text-sm text-gray-500 dark:text-gray-400">
                  <th className="p-4 font-medium">Tenant</th>
                  <th className="p-4 font-medium">Plan</th>
                  <th className="p-4 font-medium">Status</th>
                  <th className="p-4 font-medium">Trenutni period</th>
                  <th className="p-4 font-medium">Valid until</th>
                  <th className="p-4 font-medium">Auto-renew</th>
                  <th className="p-4 font-medium">Napomena</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-gray-200 dark:divide-gray-700">
                {filtered.map((s) => (
                  <tr key={s.id} className="hover:bg-gray-50 dark:hover:bg-gray-700/50">
                    <td className="p-4 font-medium text-gray-900 dark:text-white">
                      {s.tenantName}
                    </td>
                    <td className="p-4 text-sm text-gray-600 dark:text-gray-300">{s.planName}</td>
                    <td className="p-4">
                      <StatusBadge status={s.status} classes={subscriptionStatusClass(s.status)} />
                    </td>
                    <td className="p-4 text-sm text-gray-600 dark:text-gray-300">
                      {formatDateTime(s.currentPeriodStart)} – {formatDateTime(s.currentPeriodEnd)}
                    </td>
                    <td className="p-4 text-sm text-gray-600 dark:text-gray-300">
                      {formatDateTime(s.validUntil)}
                    </td>
                    <td className="p-4">
                      <span
                        className={cn(
                          'px-2 py-1 text-xs rounded-full',
                          s.cancelAtPeriodEnd
                            ? 'bg-red-100 text-red-800'
                            : 'bg-green-100 text-green-800'
                        )}
                      >
                        {s.cancelAtPeriodEnd ? 'Otkazano na kraju' : 'Auto-obnova'}
                      </span>
                    </td>
                    <td className="p-4 text-sm text-gray-500 dark:text-gray-400">
                      {s.notes ?? '—'}
                    </td>
                  </tr>
                ))}
                {filtered.length === 0 && (
                  <tr>
                    <td
                      colSpan={7}
                      className="px-4 py-12 text-center text-gray-500 dark:text-gray-400"
                    >
                      Nema pronađenih pretplata
                    </td>
                  </tr>
                )}
              </tbody>
            </table>
          </div>

          {data && (
            <Pagination
              label="Pretplate"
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
