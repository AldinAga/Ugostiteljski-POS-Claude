'use client';

import { useAudit } from '@/hooks/useApi';
import { useState } from 'react';
import { Pagination } from '@/components/Pagination';
import { DataErrorState, DataLoadingState } from '@/components/DataState';
import { LIST_PAGE_SIZE } from '@/lib/pagination';
import { formatRelative } from '@/lib/format';

/**
 * Human labels for the actions this screen shows most often. An action with no entry
 * here is rendered as-is — the raw `audit_logs.action` string — rather than being
 * dropped or relabelled into something the row does not actually say.
 */
const ACTION_LABELS: Record<string, string> = {
  TenantCreated: 'Tenant kreiran',
  TenantSuspended: 'Tenant suspendiran',
  TenantReactivated: 'Tenant reaktiviran',
  PlanChanged: 'Plan promijenjen',
  SubscriptionActivated: 'Pretplata aktivirana',
  SubscriptionRenewed: 'Pretplata obnovljena',
  SubscriptionExpired: 'Pretplata istekla',
  SubscriptionSuspended: 'Pretplata suspendirana',
  SubscriptionReactivated: 'Pretplata reaktivirana',
  EntitlementChanged: 'Entitlement promijenjen',
  ModuleOverrideAdded: 'Modul override dodan',
  ModuleOverrideRemoved: 'Modul override uklonjen',
  LocationOverrideChanged: 'Lokacijski override promijenjen',
  DeviceRegistered: 'Uređaj registriran',
  DeviceRevoked: 'Uređaj povučen',
  ManualBillingConfirmed: 'Ručno naplaćeno potvrđeno',
  SupportAccessGranted: 'Support pristup odobren',
  SigningKeyRotated: 'Signing key rotiran',
};

export default function AuditPage() {
  const [search, setSearch] = useState('');
  const [page, setPage] = useState(1);
  // `search` goes to GET /central/audit?q= — matched in the database over the whole
  // trail (action / actor id / tenant name / resource type), not over the current page.
  const { data, isLoading, isError, error, isFetching, refetch } = useAudit(
    undefined,
    search || undefined,
    {
      page,
      pageSize: LIST_PAGE_SIZE,
    }
  );

  function applySearch(term: string) {
    setSearch(term);
    setPage(1);
  }

  const rows = data?.data ?? [];

  return (
    <div className="space-y-6">
      <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-4">
        <div>
          <h1 className="text-2xl font-bold text-gray-900 dark:text-white">Audit Log</h1>
          <p className="text-gray-500 dark:text-gray-400">
            Pregled svih administrativnih akcija u centralnom sistemu
          </p>
        </div>
        <input
          type="search"
          placeholder="Pretraži audit log..."
          value={search}
          onChange={(e) => applySearch(e.target.value)}
          className="w-64 px-4 py-2 bg-white dark:bg-gray-800 border border-gray-300 dark:border-gray-600 rounded-lg text-sm focus:outline-none focus:ring-2 focus:ring-primary-500"
        />
      </div>

      {isLoading ? (
        <DataLoadingState />
      ) : isError ? (
        // An unreachable audit endpoint must never look like "nothing has happened on
        // this platform" — that is the single most dangerous empty table in this app.
        <DataErrorState error={error} onRetry={() => refetch()} testId="audit-error" />
      ) : (
        <div className="bg-white dark:bg-gray-800 rounded-lg shadow overflow-hidden">
          <div className="overflow-x-auto">
            <table className="w-full">
              <thead>
                <tr className="bg-gray-50 dark:bg-gray-700/50 text-left text-sm text-gray-500 dark:text-gray-400">
                  <th className="p-4 font-medium">Vrijeme</th>
                  <th className="p-4 font-medium">Akcija</th>
                  <th className="p-4 font-medium">Aktor</th>
                  <th className="p-4 font-medium">Tenant</th>
                  <th className="p-4 font-medium">Entitet</th>
                  <th className="p-4 font-medium">Razlog</th>
                  <th className="p-4 font-medium">IP</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-gray-200 dark:divide-gray-700">
                {rows.map((a) => (
                  <tr key={a.id} className="hover:bg-gray-50 dark:hover:bg-gray-700/50">
                    <td className="p-4 text-sm text-gray-500 dark:text-gray-400 whitespace-nowrap">
                      {formatRelative(a.createdAt)}
                    </td>
                    <td className="p-4">
                      <span className="font-mono text-sm text-gray-900 dark:text-white">
                        {a.action}
                      </span>
                      <p className="text-xs text-gray-500 dark:text-gray-400">
                        {ACTION_LABELS[a.action] ?? a.action}
                      </p>
                    </td>
                    <td className="p-4 text-sm text-gray-600 dark:text-gray-300">
                      {a.actorName ?? a.actorId ?? '—'}{' '}
                      <span className="text-xs text-gray-400">({a.actorType})</span>
                    </td>
                    <td className="p-4 text-sm text-gray-600 dark:text-gray-300">
                      {a.tenantName ?? '—'}
                    </td>
                    <td className="p-4 text-sm text-gray-600 dark:text-gray-300 font-mono">
                      {a.entityType ? `${a.entityType}:${a.entityId ?? '—'}` : '—'}
                    </td>
                    <td className="p-4 text-sm text-gray-500 dark:text-gray-400 max-w-xs truncate">
                      {a.reason ?? '—'}
                    </td>
                    <td className="p-4 text-sm font-mono text-gray-500 dark:text-gray-400">
                      {a.ip ?? '—'}
                    </td>
                  </tr>
                ))}
                {rows.length === 0 && (
                  <tr>
                    <td
                      colSpan={7}
                      className="px-4 py-12 text-center text-gray-500 dark:text-gray-400"
                    >
                      Nema audit zapisa
                    </td>
                  </tr>
                )}
              </tbody>
            </table>
          </div>

          {data && (
            <Pagination
              label="Audit zapisi"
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
