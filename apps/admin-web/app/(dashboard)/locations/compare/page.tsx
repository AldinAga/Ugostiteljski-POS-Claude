'use client';

import { useMemo, useState } from 'react';
import Link from 'next/link';
import { ArrowDown, ArrowUp, ArrowUpDown, Store } from 'lucide-react';
import { useAuthStore } from '@/stores/auth-store';
import { useOwnerDashboard } from '@/hooks';
import { PERMISSIONS } from '@/lib/permissions';
import { usePermission } from '@/components/PermissionGate';
import type { OwnerLocationMetrics } from '@/types';

type SortKey = 'revenue' | 'orderCount' | 'averageTicket' | 'revenueChangePct';

function parseChangePct(value: string): number {
  // '+12%' / '-3%' / '0%' -> 12 / -3 / 0, for numeric sort.
  const n = Number(value.replace('%', ''));
  return Number.isFinite(n) ? n : 0;
}

function formatMoney(value: number) {
  return `${value.toLocaleString('sr-RS', { minimumFractionDigits: 2, maximumFractionDigits: 2 })} RSD`;
}

const COLUMNS: { key: SortKey; label: string }[] = [
  { key: 'revenue', label: 'Promet danas' },
  { key: 'orderCount', label: 'Broj narudžbina' },
  { key: 'averageTicket', label: 'Prosečan račun' },
  { key: 'revenueChangePct', label: 'Trend vs juče' },
];

function sortLocations(
  rows: OwnerLocationMetrics[],
  key: SortKey,
  direction: 'asc' | 'desc'
): OwnerLocationMetrics[] {
  const sorted = [...rows].sort((a, b) => {
    const av = key === 'revenueChangePct' ? parseChangePct(a[key]) : a[key];
    const bv = key === 'revenueChangePct' ? parseChangePct(b[key]) : b[key];
    return av - bv;
  });
  return direction === 'desc' ? sorted.reverse() : sorted;
}

/**
 * Poredi lokacije tenant-a jednu naspram druge. Podaci dolaze isključivo iz
 * `GET /owner/dashboard` (`OwnerService.getOwnerDashboard` -> `byLocation`) —
 * već tenant-scoped na serveru (request.tenantId), pa se ovde ne prosleđuje
 * nikakav location/tenant id klijenta. Ekran ima smisla samo za tenant-e sa
 * 2+ lokacija; sa manje od toga prikazuje se prazno stanje umjesto tabele od
 * jedne stavke.
 */
export default function LocationsComparePage() {
  const tenantId = useAuthStore((s) => s.user?.tenantId ?? '');
  const canView = usePermission(PERMISSIONS.OWNER_DASHBOARD_VIEW);

  const [sortKey, setSortKey] = useState<SortKey>('revenue');
  const [sortDirection, setSortDirection] = useState<'asc' | 'desc'>('desc');

  const dashboardQuery = useOwnerDashboard(tenantId, { enabled: Boolean(tenantId) && canView });
  const byLocation = useMemo(
    () => dashboardQuery.data?.byLocation ?? [],
    [dashboardQuery.data?.byLocation]
  );

  const sorted = useMemo(
    () => sortLocations(byLocation, sortKey, sortDirection),
    [byLocation, sortKey, sortDirection]
  );

  function onSort(key: SortKey) {
    if (key === sortKey) {
      setSortDirection((d) => (d === 'desc' ? 'asc' : 'desc'));
    } else {
      setSortKey(key);
      setSortDirection('desc');
    }
  }

  return (
    <div>
      <div className="mb-6 flex flex-wrap items-center justify-between gap-3">
        <div>
          <h1 className="text-2xl font-bold admin-heading">Poređenje lokacija</h1>
          <p className="mt-1 text-sm text-gray-500 dark:text-gray-400">
            Promet, broj narudžbina i prosječan račun po lokaciji, danas naspram juče.
          </p>
        </div>
        <Link href="/locations" className="text-sm text-primary-600 hover:underline">
          Nazad na lokacije
        </Link>
      </div>

      {!canView ? (
        <div className="admin-card p-6 text-center text-gray-500 dark:text-gray-400">
          Za prikaz poređenja lokacija potrebno je ovlaštenje <code>owner.dashboard.view</code>.
        </div>
      ) : dashboardQuery.isLoading ? (
        <div role="status" className="admin-card p-6 text-center text-gray-500">
          Učitavanje…
        </div>
      ) : dashboardQuery.isError ? (
        <div role="alert" className="admin-card p-6 text-center text-red-600">
          Nije moguće učitati poređenje lokacija
          {dashboardQuery.error instanceof Error ? `: ${dashboardQuery.error.message}` : '.'}
        </div>
      ) : byLocation.length < 2 ? (
        <div className="admin-card flex flex-col items-center gap-2 p-10 text-center text-gray-500 dark:text-gray-400">
          <Store className="h-8 w-8" strokeWidth={1.5} />
          <p className="font-medium text-gray-700 dark:text-gray-300">Samo jedna lokacija</p>
          <p className="text-sm">Poređenje ima smisla tek kad tenant ima dve ili više lokacija.</p>
        </div>
      ) : (
        <div className="overflow-x-auto admin-card">
          <table className="min-w-full text-left text-sm">
            <caption className="sr-only">Poređenje lokacija po prometu</caption>
            <thead className="border-b border-gray-200 text-gray-500 dark:border-gray-700">
              <tr>
                <th scope="col" className="px-4 py-3">
                  Lokacija
                </th>
                {COLUMNS.map((col) => {
                  const active = sortKey === col.key;
                  const Icon = active
                    ? sortDirection === 'desc'
                      ? ArrowDown
                      : ArrowUp
                    : ArrowUpDown;
                  return (
                    <th key={col.key} scope="col" className="px-4 py-3">
                      <button
                        type="button"
                        onClick={() => onSort(col.key)}
                        className={`flex items-center gap-1 font-medium ${
                          active ? 'text-primary-600' : 'text-gray-500 dark:text-gray-400'
                        }`}
                        aria-label={`Sortiraj po: ${col.label}`}
                      >
                        {col.label}
                        <Icon className="h-3.5 w-3.5" strokeWidth={2} />
                      </button>
                    </th>
                  );
                })}
              </tr>
            </thead>
            <tbody>
              {sorted.map((row, index) => (
                <tr key={row.locationId} className="border-b border-gray-100 dark:border-gray-700">
                  <td className="px-4 py-3 font-medium text-gray-900 dark:text-white">
                    {sortKey === 'revenue' && sortDirection === 'desc' && (
                      <span className="mr-2 inline-block w-4 text-xs text-gray-400">
                        #{index + 1}
                      </span>
                    )}
                    {row.locationName}
                  </td>
                  <td className="px-4 py-3">{formatMoney(row.revenue)}</td>
                  <td className="px-4 py-3">{row.orderCount}</td>
                  <td className="px-4 py-3">{formatMoney(row.averageTicket)}</td>
                  <td
                    className={`px-4 py-3 ${
                      parseChangePct(row.revenueChangePct) > 0
                        ? 'text-green-600'
                        : parseChangePct(row.revenueChangePct) < 0
                          ? 'text-red-600'
                          : 'text-gray-500 dark:text-gray-400'
                    }`}
                  >
                    {row.revenueChangePct}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}
