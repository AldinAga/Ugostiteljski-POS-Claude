'use client';

import { SUPPORT_BACKEND_AVAILABLE } from '@/api/client';
import { DataErrorState, DataLoadingState, UnavailableBanner } from '@/components/DataState';
import { useSupportTickets, useSupportNotes, useTenants } from '@/hooks/useApi';
import { useMockApi } from '@/lib/env';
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

/**
 * There is NO `central/support` controller in apps/cloud-api — no tickets route, no
 * notes route, no entity behind either. This screen used to call both anyway, so in
 * mock mode it presented invented tickets as a live support queue and against a real
 * API it would have 404'd into a silently empty table.
 *
 * Same convention as the notifications screen: say it, unconditionally, at the top.
 */
function SupportUnavailableBanner() {
  const mock = useMockApi();
  return (
    <UnavailableBanner
      endpoint="GET /central/support/tickets · GET /central/support/notes"
      testId="support-unavailable-banner"
    >
      {mock
        ? 'Tiketi i bilješke ispod su isključivo lokalni demo fixturi.'
        : 'Backend nije dostupan, pa se ne prikazuje nijedan tiket ni bilješka.'}{' '}
      Support modul nije implementiran u cloud-api — ovo nije ispad i ponovni pokušaj neće
      pomoći.
    </UnavailableBanner>
  );
}

export default function SupportPage() {
  const [activeTab, setActiveTab] = useState<'tickets' | 'notes'>('tickets');
  const {
    data: tickets,
    isLoading: ticketsLoading,
    isError: ticketsIsError,
    error: ticketsError,
    refetch: refetchTickets,
  } = useSupportTickets();
  const {
    data: notes,
    isLoading: notesLoading,
    isError: notesIsError,
    error: notesError,
    refetch: refetchNotes,
  } = useSupportNotes();
  const { data: tenantsData } = useTenants();

  const tenantMap = new Map(tenantsData?.data?.map((t) => [t.id, t.displayName]) ?? []);

  return (
    <div className="space-y-6">
      <div>
        <h1 className="text-2xl font-bold text-gray-900 dark:text-white">
          Podrška{' '}
          <span className="align-middle ml-2 inline-flex items-center px-2.5 py-0.5 rounded-full text-xs font-bold bg-amber-200 text-amber-900 dark:bg-amber-700 dark:text-amber-100">
            MOCK
          </span>
        </h1>
        <p className="text-gray-500 dark:text-gray-400">
          Upravljanje support tiketima i internim bilješkama
        </p>
      </div>

      {!SUPPORT_BACKEND_AVAILABLE && <SupportUnavailableBanner />}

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

      {activeTab === 'tickets' && ticketsIsError && (
        <DataErrorState
          error={ticketsError}
          onRetry={() => refetchTickets()}
          testId="support-tickets-error"
        />
      )}

      {activeTab === 'tickets' && !ticketsIsError && (
        <div className="bg-white dark:bg-gray-800 rounded-lg shadow overflow-hidden opacity-90">
          {ticketsLoading ? (
            <DataLoadingState />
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
                        Nema support tiketa — ovaj pregled nema backend endpoint.
                      </td>
                    </tr>
                  )}
                </tbody>
              </table>
            </div>
          )}
        </div>
      )}

      {activeTab === 'notes' && notesIsError && (
        <DataErrorState
          error={notesError}
          onRetry={() => refetchNotes()}
          testId="support-notes-error"
        />
      )}

      {activeTab === 'notes' && !notesIsError && (
        <div className="bg-white dark:bg-gray-800 rounded-lg shadow overflow-hidden opacity-90">
          {notesLoading ? (
            <DataLoadingState />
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
                  Nema bilješki — ovaj pregled nema backend endpoint.
                </div>
              )}
            </div>
          )}
        </div>
      )}
    </div>
  );
}
