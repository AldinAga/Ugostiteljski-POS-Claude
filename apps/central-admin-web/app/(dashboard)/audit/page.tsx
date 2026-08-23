'use client';

import { useAudit, useTenants } from '@/hooks/useApi';
import { useState } from 'react';
import { formatRelative } from '@/lib/format';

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
  const { data, isLoading } = useAudit();
  const { data: tenantsData } = useTenants();

  const filtered =
    data?.data?.filter(
      (a) =>
        a.action.toLowerCase().includes(search.toLowerCase()) ||
        a.actorName?.toLowerCase().includes(search.toLowerCase()) ||
        a.tenantName?.toLowerCase().includes(search.toLowerCase()) ||
        a.entityType.toLowerCase().includes(search.toLowerCase())
    ) ?? [];

  return (
    <div className="space-y-6">
      <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-4">
        <div>
          <h1 className="text-2xl font-bold text-gray-900 dark:text-white">Audit Log</h1>
          <p className="text-gray-500 dark:text-gray-400">
            Pregled svih administrativnih akcija u centralnom sustavu
          </p>
        </div>
        <input
          type="search"
          placeholder="Pretraži audit log..."
          value={search}
          onChange={(e) => setSearch(e.target.value)}
          className="w-64 px-4 py-2 bg-white dark:bg-gray-800 border border-gray-300 dark:border-gray-600 rounded-lg text-sm focus:outline-none focus:ring-2 focus:ring-primary-500"
        />
      </div>

      {isLoading ? (
        <div className="flex items-center justify-center py-12">
          <div className="w-8 h-8 border-4 border-primary-200 border-t-primary-600 rounded-full animate-spin" />
        </div>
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
                {filtered.map((a) => (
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
                      {a.actorName ?? a.actorId}{' '}
                      <span className="text-xs text-gray-400">({a.actorType})</span>
                    </td>
                    <td className="p-4 text-sm text-gray-600 dark:text-gray-300">
                      {a.tenantName ?? '—'}
                    </td>
                    <td className="p-4 text-sm text-gray-600 dark:text-gray-300 font-mono">
                      {a.entityType}:{a.entityId}
                    </td>
                    <td className="p-4 text-sm text-gray-500 dark:text-gray-400 max-w-xs truncate">
                      {a.reason ?? '—'}
                    </td>
                    <td className="p-4 text-sm font-mono text-gray-500 dark:text-gray-400">
                      {a.ip ?? '—'}
                    </td>
                  </tr>
                ))}
                {filtered.length === 0 && (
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

          {data && data.totalPages > 1 && (
            <div className="p-4 border-t border-gray-200 dark:border-gray-700 flex items-center justify-between">
              <p className="text-sm text-gray-500 dark:text-gray-400">
                Stranica {data.page} od {data.totalPages} — Ukupno: {data.total}
              </p>
            </div>
          )}
        </div>
      )}
    </div>
  );
}
