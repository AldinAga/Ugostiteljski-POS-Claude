'use client';

import { usePlans } from '@/hooks/useApi';
import { DataErrorState, DataLoadingState } from '@/components/DataState';
import { formatMoney } from '@/lib/format';
import Link from 'next/link';
import { cn } from '@/lib/utils';

export default function PlansPage() {
  const { data, isLoading, isError, error, refetch } = usePlans();

  return (
    <div className="space-y-6">
      <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-4">
        <div>
          <h1 className="text-2xl font-bold text-gray-900 dark:text-white">Planovi</h1>
          <p className="text-gray-500 dark:text-gray-400">
            Upravljanje planovima i njihovim entitlement-ima
          </p>
        </div>
        <Link
          href="/dashboard/plans/new"
          className="px-4 py-2 bg-primary-600 text-white press rounded-lg hover:bg-primary-700 transition-colors text-sm font-medium"
        >
          Novi plan
        </Link>
      </div>

      {isLoading ? (
        <DataLoadingState />
      ) : isError ? (
        <DataErrorState error={error} onRetry={() => refetch()} testId="plans-error" />
      ) : (
        <div className="grid gap-6 md:grid-cols-2 lg:grid-cols-3">
          {data?.data?.map((p) => (
            <Link
              key={p.id}
              href={`/dashboard/plans/${p.id}`}
              className="block bg-white dark:bg-gray-800 rounded-lg shadow p-6 hover:shadow-md transition-shadow"
            >
              <div className="flex items-start justify-between mb-4">
                <div>
                  <h3 className="text-lg font-semibold text-gray-900 dark:text-white">{p.name}</h3>
                  <p className="text-sm text-gray-500 dark:text-gray-400">{p.slug}</p>
                </div>
                <span
                  className={cn(
                    'px-2 py-1 text-xs rounded-full',
                    p.isActive ? 'bg-green-100 text-green-800' : 'bg-gray-100 text-gray-700'
                  )}
                >
                  {p.isActive ? 'Aktivan' : 'Neaktivan'}
                </span>
              </div>
              <p className="text-sm text-gray-600 dark:text-gray-300 mb-4 line-clamp-2">
                {p.description}
              </p>
              <div className="flex items-baseline gap-2 mb-4">
                <span className="text-2xl font-bold text-gray-900 dark:text-white">
                  {formatMoney(p.priceMonthly)}
                </span>
                <span className="text-sm text-gray-500 dark:text-gray-400">/mjesec</span>
              </div>
              <div className="text-xs text-gray-500 dark:text-gray-400 mb-2">
                {formatMoney(p.priceYearly)} / godišnje
              </div>
              <div className="flex flex-wrap gap-1 mb-4">
                {p.moduleKeys.slice(0, 4).map((m) => (
                  <span
                    key={m}
                    className="px-2 py-0.5 bg-gray-100 dark:bg-gray-700 text-gray-700 dark:text-gray-200 rounded text-xs"
                  >
                    {m}
                  </span>
                ))}
                {p.moduleKeys.length > 4 && (
                  <span className="px-2 py-0.5 bg-gray-100 dark:bg-gray-700 text-gray-500 dark:text-gray-400 rounded text-xs">
                    +{p.moduleKeys.length - 4} više
                  </span>
                )}
              </div>
              <div className="border-t border-gray-200 dark:border-gray-700 pt-4 text-xs text-gray-500 dark:text-gray-400">
                Lokacije: {p.limits.maxLocations ?? '∞'} · POS: {p.limits.maxPosDevices ?? '∞'} ·
                KDS: {p.limits.maxKdsDevices ?? '∞'}
              </div>
            </Link>
          ))}
          {(!data?.data || data.data.length === 0) && (
            <div className="col-span-full text-center py-12 text-gray-500 dark:text-gray-400">
              Nema definiranih planova
            </div>
          )}
        </div>
      )}
    </div>
  );
}
