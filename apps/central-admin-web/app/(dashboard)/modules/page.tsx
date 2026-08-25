'use client';

import { useModules } from '@/hooks/useApi';
import { DataErrorState, DataLoadingState } from '@/components/DataState';
import { cn } from '@/lib/utils';

const CATEGORY_LABELS: Record<string, { label: string; color: string }> = {
  core: { label: 'Core', color: 'bg-gray-100 text-gray-800 dark:bg-gray-700 dark:text-gray-200' },
  commercial: {
    label: 'Komercijalni',
    color: 'bg-blue-100 text-blue-800 dark:bg-blue-900/40 dark:text-blue-300',
  },
  compliance: {
    label: 'Compliance',
    color: 'bg-red-100 text-red-800 dark:bg-red-900/40 dark:text-red-300',
  },
  integration: {
    label: 'Integracije',
    color: 'bg-purple-100 text-purple-800 dark:bg-purple-900/40 dark:text-purple-300',
  },
};

export default function ModulesPage() {
  const { data, isLoading, isError, error, refetch } = useModules();

  return (
    <div className="space-y-6">
      <div>
        <h1 className="text-2xl font-bold text-gray-900 dark:text-white">Katalog modula</h1>
        <p className="text-gray-500 dark:text-gray-400">
          Definicija dostupnih modula i njihovih zavisnosti
        </p>
      </div>

      {isLoading ? (
        <DataLoadingState />
      ) : isError ? (
        <DataErrorState error={error} onRetry={() => refetch()} testId="modules-error" />
      ) : (
        <div className="bg-white dark:bg-gray-800 rounded-lg shadow overflow-hidden">
          <div className="overflow-x-auto">
            <table className="w-full">
              <thead>
                <tr className="bg-gray-50 dark:bg-gray-700/50 text-left text-sm text-gray-500 dark:text-gray-400">
                  <th className="p-4 font-medium">Modul</th>
                  <th className="p-4 font-medium">Kategorija</th>
                  <th className="p-4 font-medium">Tip</th>
                  <th className="p-4 font-medium">Lokacijski override</th>
                  <th className="p-4 font-medium">Komercijalni toggle</th>
                  <th className="p-4 font-medium">Zavisnosti</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-gray-200 dark:divide-gray-700">
                {data?.data?.map((m) => (
                  <tr key={m.key} className="hover:bg-gray-50 dark:hover:bg-gray-700/50">
                    <td className="p-4 font-mono text-sm text-gray-900 dark:text-white">{m.key}</td>
                    <td className="p-4">
                      <span
                        className={cn(
                          'px-2 py-1 text-xs rounded-full',
                          CATEGORY_LABELS[m.category]?.color
                        )}
                      >
                        {CATEGORY_LABELS[m.category]?.label ?? m.category}
                      </span>
                    </td>
                    <td className="p-4">
                      <span
                        className={cn(
                          'px-2 py-1 text-xs rounded-full',
                          m.isCore ? 'bg-purple-100 text-purple-800' : 'bg-green-100 text-green-800'
                        )}
                      >
                        {m.isCore ? 'Core (sistemski)' : 'Komercijalni'}
                      </span>
                    </td>
                    <td className="p-4">
                      <span
                        className={cn(
                          'px-2 py-1 text-xs rounded-full',
                          m.locationOverrideAllowed
                            ? 'bg-green-100 text-green-800'
                            : 'bg-gray-100 text-gray-700'
                        )}
                      >
                        {m.locationOverrideAllowed ? 'Dozvoljen' : 'Zabranjen'}
                      </span>
                    </td>
                    <td className="p-4">
                      <span
                        className={cn(
                          'px-2 py-1 text-xs rounded-full',
                          m.commercialToggleAllowed
                            ? 'bg-green-100 text-green-800'
                            : 'bg-gray-100 text-gray-700'
                        )}
                      >
                        {m.commercialToggleAllowed ? 'Dozvoljen' : 'Zabranjen'}
                      </span>
                    </td>
                    <td className="p-4 text-sm text-gray-600 dark:text-gray-300 font-mono">
                      {m.dependencies.length > 0 ? m.dependencies.join(', ') : '—'}
                    </td>
                  </tr>
                ))}
                {(!data?.data || data.data.length === 0) && (
                  <tr>
                    <td
                      colSpan={6}
                      className="px-4 py-12 text-center text-gray-500 dark:text-gray-400"
                    >
                      Nema definiranih modula
                    </td>
                  </tr>
                )}
              </tbody>
            </table>
          </div>
        </div>
      )}
    </div>
  );
}
