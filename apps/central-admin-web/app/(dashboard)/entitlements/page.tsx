'use client';

import { useEntitlements, useTenants } from '@/hooks/useApi';
import { useState } from 'react';
import { Pagination } from '@/components/Pagination';
import { DataErrorState, DataLoadingState } from '@/components/DataState';
import { LIST_PAGE_SIZE } from '@/lib/pagination';
import { formatDateTime } from '@/lib/format';
import { subscriptionStatusClass } from '@/lib/status-styles';
import { subscriptionStatusLabel } from '@/lib/status-labels';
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

const ACK_CLASSES: Record<string, string> = {
  ACKED: 'bg-green-100 text-green-800 dark:bg-green-900/40 dark:text-green-300',
  PENDING: 'bg-blue-100 text-blue-800 dark:bg-blue-900/40 dark:text-blue-300',
  STALE: 'bg-amber-100 text-amber-800 dark:bg-amber-900/40 dark:text-amber-300',
  FAILED: 'bg-red-100 text-red-800 dark:bg-red-900/40 dark:text-red-300',
};

const ACK_LABEL: Record<string, string> = {
  ACKED: 'Potvrđena',
  PENDING: 'Čeka potvrdu',
  STALE: 'Zastarjela',
  FAILED: 'Neuspjela',
};

export default function EntitlementsPage() {
  const [page, setPage] = useState(1);
  const {
    data: entitlements,
    isLoading: entLoading,
    isError: entError,
    error: entErrorObj,
    isFetching: entFetching,
    refetch: refetchEntitlements,
  } = useEntitlements({ page, pageSize: LIST_PAGE_SIZE });
  // Tenants here are only a display-name lookup. If that side request fails the
  // revisions themselves are still real, so we fall back to the raw tenant id rather
  // than blanking the page — but we do not pretend the name is unknown-because-empty.
  const { data: tenantsData, isError: tenantsError } = useTenants();

  const tenantMap = new Map(tenantsData?.data?.map((t) => [t.id, t.displayName]) ?? []);

  return (
    <div className="space-y-6">
      <div>
        <h1 className="text-2xl font-bold admin-heading">Licence (revizije)</h1>
        <p className="text-gray-500 dark:text-gray-400">
          Potpisane licence — koje module i limite svaki klijent smije koristiti — i da li
          su ih uređaji na lokaciji potvrdili
        </p>
      </div>

      {tenantsError && !entError && (
        <p
          role="status"
          className="text-sm text-amber-800 dark:text-amber-300"
          data-testid="entitlements-tenant-names-degraded"
        >
          Imena klijenata nisu dohvaćena — prikazani su ID-evi.
        </p>
      )}

      {entLoading ? (
        <DataLoadingState />
      ) : entError ? (
        <DataErrorState
          error={entErrorObj}
          onRetry={() => refetchEntitlements()}
          testId="entitlements-error"
        />
      ) : (
        <div className="admin-card overflow-hidden">
          <div className="overflow-x-auto">
            <table className="w-full">
              <thead>
                <tr className="bg-gray-50 dark:bg-gray-700/50 text-left text-sm text-gray-500 dark:text-gray-400">
                  <th className="p-4 font-medium">Klijent</th>
                  <th className="p-4 font-medium">Revizija</th>
                  <th className="p-4 font-medium">Status</th>
                  <th className="p-4 font-medium">Važi od</th>
                  <th className="p-4 font-medium">Važi do</th>
                  <th className="p-4 font-medium">Izdata</th>
                  <th className="p-4 font-medium">ID ključa</th>
                  <th className="p-4 font-medium">Modula</th>
                  <th className="p-4 font-medium">Potvrda</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-gray-200 dark:divide-gray-700">
                {entitlements?.data?.map((e) => (
                  <tr key={e.id} className="hover:bg-gray-50 dark:hover:bg-gray-700/50">
                    <td className="p-4 font-medium text-gray-900 dark:text-white">
                      {tenantMap.get(e.tenantId) ?? e.tenantName ?? e.tenantId}
                    </td>
                    <td className="p-4 font-mono text-sm text-gray-600 dark:text-gray-300">
                      #{e.revision}
                    </td>
                    <td className="p-4">
                      <StatusBadge
                        status={subscriptionStatusLabel(e.status)}
                        classes={subscriptionStatusClass(e.status as any)}
                      />
                    </td>
                    <td className="p-4 text-sm text-gray-600 dark:text-gray-300">
                      {formatDateTime(e.validFrom)}
                    </td>
                    <td className="p-4 text-sm text-gray-600 dark:text-gray-300">
                      {formatDateTime(e.validUntil)}
                    </td>
                    <td className="p-4 text-sm text-gray-600 dark:text-gray-300">
                      {formatDateTime(e.issuedAt)}
                    </td>
                    <td className="p-4 text-sm font-mono text-gray-500 dark:text-gray-400">
                      {e.keyId}
                    </td>
                    <td className="p-4 text-sm text-gray-600 dark:text-gray-300">
                      {e.moduleCount}
                    </td>
                    <td className="p-4">
                      <span
                        className={cn(
                          'inline-flex items-center px-2.5 py-0.5 rounded-full text-xs font-medium',
                          ACK_CLASSES[e.ackStatus]
                        )}
                      >
                        {ACK_LABEL[e.ackStatus] ?? e.ackStatus}
                      </span>
                    </td>
                  </tr>
                ))}
                {(!entitlements?.data || entitlements.data.length === 0) && (
                  <tr>
                    <td
                      colSpan={9}
                      className="px-4 py-12 text-center text-gray-500 dark:text-gray-400"
                    >
                      Nema izdatih licenci
                    </td>
                  </tr>
                )}
              </tbody>
            </table>
          </div>

          {entitlements && (
            <Pagination
              label="Revizije licenci"
              page={entitlements.page}
              totalPages={entitlements.totalPages}
              total={entitlements.total}
              isFetching={entFetching}
              onPageChange={setPage}
            />
          )}
        </div>
      )}
    </div>
  );
}
