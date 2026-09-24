'use client';

import { HelpCircle, Monitor, Smartphone, type LucideIcon } from 'lucide-react';
import { useDevices, useSetDeviceUpdateChannel } from '@/hooks/useApi';
import { useState } from 'react';
import { Pagination } from '@/components/Pagination';
import { DataErrorState, DataLoadingState } from '@/components/DataState';
import { LIST_PAGE_SIZE } from '@/lib/pagination';
import { formatRelative } from '@/lib/format';
import { fleetStatusClass } from '@/lib/status-styles';
import { cn } from '@/lib/utils';
import type { DeviceUpdateChannel } from '@/types';

const CHANNEL_LABELS: Record<DeviceUpdateChannel, string> = {
  internal: 'Internal',
  pilot: 'Pilot',
  stable: 'Stable',
};

/** ADR-0021 — per-row rollout-cohort dropdown. Own component so its pending/error
 *  state (from the mutation) doesn't re-render the whole devices table on every keystroke
 *  elsewhere on the page. */
function ChannelSelect({ deviceId, channel }: { deviceId: string; channel?: DeviceUpdateChannel }) {
  const setChannel = useSetDeviceUpdateChannel();
  return (
    <select
      value={channel ?? 'stable'}
      disabled={setChannel.isPending}
      onChange={(e) =>
        setChannel.mutate({ id: deviceId, channel: e.target.value as DeviceUpdateChannel })
      }
      className="px-2 py-1 bg-white dark:bg-gray-800 border border-gray-300 dark:border-gray-600 rounded-md text-xs focus:outline-none focus:ring-2 focus:ring-primary-500 disabled:opacity-50"
      aria-label="Update channel"
    >
      {(Object.keys(CHANNEL_LABELS) as DeviceUpdateChannel[]).map((c) => (
        <option key={c} value={c}>
          {CHANNEL_LABELS[c]}
        </option>
      ))}
    </select>
  );
}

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

const TYPE_ICONS: Record<string, LucideIcon> = {
  GATEWAY: Monitor,
  POS: Smartphone,
  KDS: Monitor,
  OWNER_MOBILE: Smartphone,
  OTHER: HelpCircle,
};

export default function DevicesPage() {
  const [search, setSearch] = useState('');
  const [typeFilter, setTypeFilter] = useState<string>('');
  const [page, setPage] = useState(1);
  const { data, isLoading, isError, error, isFetching, refetch } = useDevices(undefined, {
    page,
    pageSize: LIST_PAGE_SIZE,
  });

  const types = ['GATEWAY', 'POS', 'KDS', 'OWNER_MOBILE'] as const;

  const filtered =
    data?.data?.filter((d) => {
      const matchesSearch =
        d.displayName.toLowerCase().includes(search.toLowerCase()) ||
        d.tenantName?.toLowerCase().includes(search.toLowerCase()) ||
        d.locationName?.toLowerCase().includes(search.toLowerCase());
      const matchesType = !typeFilter || d.type === typeFilter;
      return matchesSearch && matchesType;
    }) ?? [];

  return (
    <div className="space-y-6">
      <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-4">
        <div>
          <h1 className="text-2xl font-bold admin-heading">Uređaji</h1>
          <p className="text-gray-500 dark:text-gray-400">
            Pregled svih registrovanih uređaja i njihovog stanja
          </p>
        </div>
        <div className="flex gap-2 flex-wrap">
          <input
            type="search"
            placeholder="Pretraži uređaje..."
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            className="w-64 px-4 py-2 bg-white dark:bg-gray-800 border border-gray-300 dark:border-gray-600 rounded-lg text-sm focus:outline-none focus:ring-2 focus:ring-primary-500"
          />
          <select
            value={typeFilter}
            onChange={(e) => setTypeFilter(e.target.value)}
            className="px-4 py-2 bg-white dark:bg-gray-800 border border-gray-300 dark:border-gray-600 rounded-lg text-sm focus:outline-none focus:ring-2 focus:ring-primary-500"
          >
            <option value="">Svi tipovi</option>
            {types.map((t) => (
              <option key={t} value={t}>
                {t}
              </option>
            ))}
          </select>
        </div>
      </div>

      {isLoading ? (
        <DataLoadingState />
      ) : isError ? (
        // "0 uređaja" and "we could not reach the fleet API" look identical in a table.
        // An operator deciding whether a site is down must not have to guess which.
        <DataErrorState error={error} onRetry={() => refetch()} testId="devices-error" />
      ) : (
        <div className="admin-card overflow-hidden">
          <div className="overflow-x-auto">
            <table className="w-full">
              <thead>
                <tr className="bg-gray-50 dark:bg-gray-700/50 text-left text-sm text-gray-500 dark:text-gray-400">
                  <th className="p-4 font-medium">Uređaj</th>
                  <th className="p-4 font-medium">Tip</th>
                  <th className="p-4 font-medium">Klijent / Lokacija</th>
                  <th className="p-4 font-medium">Verzija</th>
                  <th className="p-4 font-medium">Ent. Rev.</th>
                  <th className="p-4 font-medium">Status</th>
                  <th className="p-4 font-medium">Zadnji heartbeat</th>
                  <th className="p-4 font-medium">Update kanal</th>
                  <th className="p-4 font-medium">Akcije</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-gray-200 dark:divide-gray-700">
                {filtered.map((d) => (
                  <tr key={d.id} className="hover:bg-gray-50 dark:hover:bg-gray-700/50">
                    <td className="p-4 flex items-center gap-2">
                      {(() => {
                        const TypeIcon = TYPE_ICONS[d.type] ?? HelpCircle;
                        return (
                          <TypeIcon className="w-4 h-4 text-gray-500 dark:text-gray-400 flex-shrink-0" />
                        );
                      })()}
                      <span className="font-medium text-gray-900 dark:text-white">
                        {d.displayName}
                      </span>
                    </td>
                    <td className="p-4 text-sm text-gray-600 dark:text-gray-300">{d.type}</td>
                    <td className="p-4 text-sm text-gray-600 dark:text-gray-300">
                      {d.tenantName} {d.locationName && `· ${d.locationName}`}
                    </td>
                    <td className="p-4 text-sm text-gray-600 dark:text-gray-300">
                      {d.appVersion ?? '—'}
                    </td>
                    <td className="p-4 text-sm font-mono text-gray-500 dark:text-gray-400">
                      {d.entitlementRevision ? `#${d.entitlementRevision}` : '—'}
                    </td>
                    <td className="p-4">
                      <StatusBadge status={d.status} classes={fleetStatusClass(d.status)} />
                    </td>
                    <td className="p-4 text-sm text-gray-500 dark:text-gray-400">
                      {d.lastHeartbeatAt ? formatRelative(d.lastHeartbeatAt) : 'nikada'}
                    </td>
                    <td className="p-4">
                      <ChannelSelect deviceId={d.id} channel={d.updateChannel} />
                    </td>
                    <td className="p-4">
                      <div className="flex items-center gap-2">
                        {d.status !== 'REVOKED' && (
                          <button className="text-sm text-red-600 hover:underline">Revoke</button>
                        )}
                        {d.status === 'REVOKED' && (
                          <span className="text-sm text-gray-500">Povučeno</span>
                        )}
                      </div>
                    </td>
                  </tr>
                ))}
                {filtered.length === 0 && (
                  <tr>
                    <td
                      colSpan={9}
                      className="px-4 py-12 text-center text-gray-500 dark:text-gray-400"
                    >
                      Nema pronađenih uređaja
                    </td>
                  </tr>
                )}
              </tbody>
            </table>
          </div>

          {data && (
            <Pagination
              label="Uređaji"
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
