'use client';

import { Bell, Link2, Mail, type LucideIcon } from 'lucide-react';
import { NOTIFICATIONS_BACKEND_AVAILABLE } from '@/api/client';
import { DataErrorState, DataLoadingState, UnavailableBanner } from '@/components/DataState';
import { useNotifications } from '@/hooks/useApi';
import { useMockApi } from '@/lib/env';
import { formatDateTime, formatRelative } from '@/lib/format';
import { cn } from '@/lib/utils';

const CHANNEL_ICONS: Record<string, LucideIcon> = {
  EMAIL: Mail,
  IN_APP: Bell,
  WEBHOOK: Link2,
};

const STATUS_CLASSES: Record<string, string> = {
  QUEUED: 'bg-blue-100 text-blue-800 dark:bg-blue-900/40 dark:text-blue-300',
  SENT: 'bg-green-100 text-green-800 dark:bg-green-900/40 dark:text-green-300',
  FAILED: 'bg-red-100 text-red-800 dark:bg-red-900/40 dark:text-red-300',
  CANCELLED: 'bg-gray-100 text-gray-700 dark:bg-gray-700 dark:text-gray-300',
};

/**
 * There is NO `GET /central/notifications` in apps/cloud-api. This screen used to call
 * one anyway and, in mock mode, render invented rows that were indistinguishable from
 * live platform data. It now says so, loudly and unconditionally, at the top of the
 * page: every row below the banner is a demo fixture, never a real delivery.
 *
 * The engine behind notifications (`notification_events` / `notification_deliveries`)
 * is real but tenant- and employee-scoped; a cross-tenant operator feed over it would
 * expose tenant business content and named employee recipients to platform staff, so
 * it is intentionally not built here without a product decision.
 */
function NotificationsUnavailableBanner() {
  const mock = useMockApi();
  return (
    <UnavailableBanner
      endpoint="GET /central/notifications"
      testId="notifications-unavailable-banner"
    >
      {mock
        ? 'Tablica ispod prikazuje isključivo lokalne demo zapise iz mock fixtura.'
        : 'Backend nije dostupan, pa se ne prikazuje nijedan zapis.'}{' '}
      Notifikacijski modul (<code className="font-mono">notification_events</code>) je tenant- i
      zaposlenik-scoped; unakrsni operatorski pregled nije implementiran.
    </UnavailableBanner>
  );
}

export default function NotificationsPage() {
  const { data, isLoading, isError, error, refetch } = useNotifications();
  const rows = data?.data ?? [];

  return (
    <div className="space-y-6">
      <div>
        <h1 className="text-2xl font-bold admin-heading">
          Obavijesti{' '}
          <span className="align-middle ml-2 inline-flex items-center px-2.5 py-0.5 rounded-full text-xs font-bold bg-amber-200 text-amber-900 dark:bg-amber-700 dark:text-amber-100">
            MOCK
          </span>
        </h1>
        <p className="text-gray-500 dark:text-gray-400">
          Pregled poslanih i zakazanih obavijesti (email, in-app, webhook)
        </p>
      </div>

      {!NOTIFICATIONS_BACKEND_AVAILABLE && <NotificationsUnavailableBanner />}

      {isLoading ? (
        <DataLoadingState />
      ) : isError ? (
        <DataErrorState error={error} onRetry={() => refetch()} testId="notifications-error" />
      ) : (
        <div className="admin-card overflow-hidden opacity-90">
          <div className="overflow-x-auto">
            <table className="w-full">
              <thead>
                <tr className="bg-gray-50 dark:bg-gray-700/50 text-left text-sm text-gray-500 dark:text-gray-400">
                  <th className="p-4 font-medium">Tip</th>
                  <th className="p-4 font-medium">Kanal</th>
                  <th className="p-4 font-medium">Klijent</th>
                  <th className="p-4 font-medium">Naslov</th>
                  <th className="p-4 font-medium">Status</th>
                  <th className="p-4 font-medium">Zakazano</th>
                  <th className="p-4 font-medium">Poslano</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-gray-200 dark:divide-gray-700">
                {rows.map((n) => (
                  <tr key={n.id} className="hover:bg-gray-50 dark:hover:bg-gray-700/50">
                    <td className="p-4 text-sm font-mono text-gray-600 dark:text-gray-300">
                      <span className="mr-2 text-[10px] font-bold uppercase tracking-wide text-amber-700 dark:text-amber-400">
                        mock
                      </span>
                      {n.type}
                    </td>
                    <td className="p-4 flex items-center gap-2">
                      {(() => {
                        const ChannelIcon = CHANNEL_ICONS[n.channel] ?? Bell;
                        return <ChannelIcon className="w-4 h-4 text-gray-500 dark:text-gray-400" />;
                      })()}
                      <span className="text-sm text-gray-600 dark:text-gray-300">{n.channel}</span>
                    </td>
                    <td className="p-4 text-sm text-gray-600 dark:text-gray-300">
                      {n.tenantName ?? 'Sistemska'}
                    </td>
                    <td className="p-4 text-sm text-gray-900 dark:text-white max-w-xs truncate">
                      {n.subject}
                    </td>
                    <td className="p-4">
                      <span
                        className={cn(
                          'inline-flex items-center px-2.5 py-0.5 rounded-full text-xs font-medium',
                          STATUS_CLASSES[n.status]
                        )}
                      >
                        {n.status}
                      </span>
                    </td>
                    <td className="p-4 text-sm text-gray-500 dark:text-gray-400">
                      {n.scheduledAt ? formatDateTime(n.scheduledAt) : '—'}
                    </td>
                    <td className="p-4 text-sm text-gray-500 dark:text-gray-400">
                      {n.sentAt ? formatRelative(n.sentAt) : '—'}
                    </td>
                  </tr>
                ))}
                {rows.length === 0 && (
                  <tr>
                    <td
                      colSpan={7}
                      className="px-4 py-12 text-center text-gray-500 dark:text-gray-400"
                    >
                      Nema obavijesti — ovaj pregled nema backend endpoint.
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
