'use client';

import { useNotifications } from '@/hooks/useApi';
import { formatDateTime, formatRelative } from '@/lib/format';
import { cn } from '@/lib/utils';

const CHANNEL_ICONS = {
  EMAIL: '📧',
  IN_APP: '🔔',
  WEBHOOK: '🔗',
};

const STATUS_CLASSES: Record<string, string> = {
  QUEUED: 'bg-blue-100 text-blue-800 dark:bg-blue-900/40 dark:text-blue-300',
  SENT: 'bg-green-100 text-green-800 dark:bg-green-900/40 dark:text-green-300',
  FAILED: 'bg-red-100 text-red-800 dark:bg-red-900/40 dark:text-red-300',
  CANCELLED: 'bg-gray-100 text-gray-700 dark:bg-gray-700 dark:text-gray-300',
};

export default function NotificationsPage() {
  const { data, isLoading } = useNotifications();

  return (
    <div className="space-y-6">
      <div>
        <h1 className="text-2xl font-bold text-gray-900 dark:text-white">Obavijesti</h1>
        <p className="text-gray-500 dark:text-gray-400">
          Pregled poslanih i zakazanih obavijesti (email, in-app, webhook)
        </p>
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
                  <th className="p-4 font-medium">Tip</th>
                  <th className="p-4 font-medium">Kanal</th>
                  <th className="p-4 font-medium">Tenant</th>
                  <th className="p-4 font-medium">Naslov</th>
                  <th className="p-4 font-medium">Status</th>
                  <th className="p-4 font-medium">Zakazano</th>
                  <th className="p-4 font-medium">Poslano</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-gray-200 dark:divide-gray-700">
                {data?.data?.map((n) => (
                  <tr key={n.id} className="hover:bg-gray-50 dark:hover:bg-gray-700/50">
                    <td className="p-4 text-sm font-mono text-gray-600 dark:text-gray-300">
                      {n.type}
                    </td>
                    <td className="p-4 flex items-center gap-2">
                      <span>{CHANNEL_ICONS[n.channel]}</span>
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
                {(!data?.data || data.data.length === 0) && (
                  <tr>
                    <td
                      colSpan={7}
                      className="px-4 py-12 text-center text-gray-500 dark:text-gray-400"
                    >
                      Nema obavijesti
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
