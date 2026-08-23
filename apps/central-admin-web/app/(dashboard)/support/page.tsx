'use client';

import { useSupportTickets, useSupportNotes, useTenants } from '@/hooks/useApi';
import { useState } from 'react';
import { formatRelative } from '@/lib/format';
import { priorityClass } from '@/lib/status-styles';
import { cn } from '@/lib/utils';

const STATUS_LABELS: Record<string, string> = {
  open: 'Otvoreno',
  in_progress: 'U toku',
  resolved: 'Riješeno',
  closed: 'Zatvoreno',
};

export default function SupportPage() {
  const [activeTab, setActiveTab] = useState<'tickets' | 'notes'>('tickets');
  const { data: tickets, isLoading: ticketsLoading } = useSupportTickets();
  const { data: notes, isLoading: notesLoading } = useSupportNotes();
  const { data: tenantsData } = useTenants();

  const tenantMap = new Map(tenantsData?.data?.map((t) => [t.id, t.displayName]) ?? []);

  return (
    <div className="space-y-6">
      <div>
        <h1 className="text-2xl font-bold text-gray-900 dark:text-white">Podrška</h1>
        <p className="text-gray-500 dark:text-gray-400">
          Upravljanje support tiketima i internim bilješkama
        </p>
      </div>

      {/* Tabs */}
      <div className="border-b border-gray-200 dark:border-gray-700">
        <nav className="flex gap-8" aria-label="Support tabs">
          <button
            onClick={() => setActiveTab('tickets')}
            className={cn(
              'py-3 px-1 border-b-2 font-medium text-sm transition-colors',
              activeTab === 'tickets'
                ? 'border-primary-600 text-primary-600'
                : 'border-transparent text-gray-500 hover:text-gray-700'
            )}
          >
            Tiketi ({tickets?.data?.length ?? 0})
          </button>
          <button
            onClick={() => setActiveTab('notes')}
            className={cn(
              'py-3 px-1 border-b-2 font-medium text-sm transition-colors',
              activeTab === 'notes'
                ? 'border-primary-600 text-primary-600'
                : 'border-transparent text-gray-500 hover:text-gray-700'
            )}
          >
            Bilješke ({notes?.length ?? 0})
          </button>
        </nav>
      </div>

      {activeTab === 'tickets' && (
        <div className="bg-white dark:bg-gray-800 rounded-lg shadow overflow-hidden">
          {ticketsLoading ? (
            <div className="flex items-center justify-center py-12">
              <div className="w-8 h-8 border-4 border-primary-200 border-t-primary-600 rounded-full animate-spin" />
            </div>
          ) : (
            <div className="overflow-x-auto">
              <table className="w-full">
                <thead>
                  <tr className="bg-gray-50 dark:bg-gray-700/50 text-left text-sm text-gray-500 dark:text-gray-400">
                    <th className="p-4 font-medium">Tenant</th>
                    <th className="p-4 font-medium">Naslov</th>
                    <th className="p-4 font-medium">Status</th>
                    <th className="p-4 font-medium">Prioritet</th>
                    <th className="p-4 font-medium">Kreirano</th>
                    <th className="p-4 font-medium">Ažurirano</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-gray-200 dark:divide-gray-700">
                  {tickets?.data?.map((t) => (
                    <tr key={t.id} className="hover:bg-gray-50 dark:hover:bg-gray-700/50">
                      <td className="p-4 font-medium text-gray-900 dark:text-white">
                        {t.tenantName}
                      </td>
                      <td className="p-4 text-sm text-gray-600 dark:text-gray-300">{t.subject}</td>
                      <td className="p-4">
                        <span className="inline-flex items-center px-2.5 py-0.5 rounded-full text-xs font-medium bg-blue-100 text-blue-800 dark:bg-blue-900/40 dark:text-blue-300">
                          {STATUS_LABELS[t.status] ?? t.status}
                        </span>
                      </td>
                      <td className="p-4">
                        <span
                          className={cn(
                            'inline-flex items-center px-2.5 py-0.5 rounded-full text-xs font-medium',
                            priorityClass(t.priority)
                          )}
                        >
                          {t.priority}
                        </span>
                      </td>
                      <td className="p-4 text-sm text-gray-500 dark:text-gray-400">
                        {formatRelative(t.createdAt)}
                      </td>
                      <td className="p-4 text-sm text-gray-500 dark:text-gray-400">
                        {formatRelative(t.updatedAt)}
                      </td>
                    </tr>
                  ))}
                  {(!tickets?.data || tickets.data.length === 0) && (
                    <tr>
                      <td
                        colSpan={6}
                        className="px-4 py-12 text-center text-gray-500 dark:text-gray-400"
                      >
                        Nema support tiketa
                      </td>
                    </tr>
                  )}
                </tbody>
              </table>
            </div>
          )}
        </div>
      )}

      {activeTab === 'notes' && (
        <div className="bg-white dark:bg-gray-800 rounded-lg shadow overflow-hidden">
          {notesLoading ? (
            <div className="flex items-center justify-center py-12">
              <div className="w-8 h-8 border-4 border-primary-200 border-t-primary-600 rounded-full animate-spin" />
            </div>
          ) : (
            <div className="divide-y divide-gray-200 dark:divide-gray-700">
              {notes?.map((n) => (
                <div key={n.id} className="p-6 hover:bg-gray-50 dark:hover:bg-gray-700/50">
                  <div className="flex items-start justify-between gap-4 mb-2">
                    <div>
                      <p className="font-medium text-gray-900 dark:text-white">
                        {tenantMap.get(n.tenantId) ?? n.tenantName}
                      </p>
                      <p className="text-sm text-gray-500 dark:text-gray-400">
                        {n.authorName} · {formatRelative(n.createdAt)}
                      </p>
                    </div>
                  </div>
                  <p className="text-gray-600 dark:text-gray-300 whitespace-pre-wrap">{n.body}</p>
                </div>
              ))}
              {(!notes || notes.length === 0) && (
                <div className="p-12 text-center text-gray-500 dark:text-gray-400">
                  Nema bilješki
                </div>
              )}
            </div>
          )}
        </div>
      )}
    </div>
  );
}
