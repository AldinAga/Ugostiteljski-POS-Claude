'use client';

import {
  AlertTriangle,
  Building2,
  CheckCircle2,
  Headphones,
  Monitor,
  RefreshCw,
  Repeat,
  type LucideIcon,
} from 'lucide-react';
import { useHealthSummary, useTenants, useDevices, useSupportTickets } from '@/hooks/useApi';
import { DataErrorState } from '@/components/DataState';
import { formatDateTime, formatRelative } from '@/lib/format';
import { fleetStatusClass } from '@/lib/status-styles';
import { cn } from '@/lib/utils';

const STATUS_BADGES = {
  ACTIVE: {
    label: 'Aktivno',
    class: 'bg-green-100 text-green-800 dark:bg-green-900/40 dark:text-green-300',
  },
  TRIAL: {
    label: 'Probno',
    class: 'bg-blue-100 text-blue-800 dark:bg-blue-900/40 dark:text-blue-300',
  },
  PAST_DUE: {
    label: 'Dospeje',
    class: 'bg-amber-100 text-amber-800 dark:bg-amber-900/40 dark:text-amber-300',
  },
  SUSPENDED: {
    label: 'Suspendirano',
    class: 'bg-orange-100 text-orange-800 dark:bg-orange-900/40 dark:text-orange-300',
  },
  EXPIRED: {
    label: 'Isteklo',
    class: 'bg-red-100 text-red-800 dark:bg-red-900/40 dark:text-red-300',
  },
  CANCELLED: {
    label: 'Otkazano',
    class: 'bg-gray-100 text-gray-700 dark:bg-gray-700 dark:text-gray-300',
  },
} as const;

function StatCard({
  title,
  value,
  trend,
  icon: Icon,
  color = 'primary',
}: {
  title: string;
  value: string | number;
  trend?: string;
  icon: LucideIcon;
  color?: 'primary' | 'green' | 'amber' | 'red' | 'blue';
}) {
  const colors = {
    primary: 'bg-gradient-to-br from-primary-500 to-primary-700',
    green: 'bg-gradient-to-br from-emerald-400 to-emerald-600',
    amber: 'bg-gradient-to-br from-amber-400 to-amber-600',
    red: 'bg-gradient-to-br from-red-400 to-red-600',
    blue: 'bg-gradient-to-br from-blue-400 to-blue-600',
  };
  return (
    <div className="admin-card p-6">
      <div className="flex items-start justify-between">
        <div>
          <p className="text-sm text-gray-500 dark:text-gray-400 mb-1">{title}</p>
          <p className="text-2xl font-bold text-gray-900 dark:text-white">{value}</p>
          {trend && <p className="text-xs text-green-600 dark:text-green-400 mt-1">{trend}</p>}
        </div>
        <div
          className={cn(
            'w-12 h-12 rounded-xl flex items-center justify-center text-white shadow-md',
            colors[color]
          )}
        >
          <Icon className="w-5 h-5" strokeWidth={2.25} />
        </div>
      </div>
    </div>
  );
}

function StatusBadge({ status }: { status: string }) {
  const cfg = STATUS_BADGES[status as keyof typeof STATUS_BADGES] || {
    label: status,
    class: 'bg-gray-100 text-gray-700',
  };
  return (
    <span
      className={`inline-flex items-center px-2.5 py-0.5 rounded-full text-xs font-medium ${cfg.class}`}
    >
      {cfg.label}
    </span>
  );
}

export default function DashboardPage() {
  const {
    data: health,
    isLoading: healthLoading,
    isError: healthIsError,
    error: healthError,
    refetch: refetchHealth,
  } = useHealthSummary();
  const {
    data: tenants,
    isError: tenantsIsError,
    error: tenantsError,
    refetch: refetchTenants,
  } = useTenants();
  const {
    data: devices,
    isError: devicesIsError,
    error: devicesError,
    refetch: refetchDevices,
  } = useDevices();
  // Support tickets have no backend route (see SUPPORT_BACKEND_AVAILABLE), so this is
  // empty against a real API and demo fixtures under the app-wide mock banner. The
  // alert card it feeds is labelled accordingly rather than posing as a live queue.
  const { data: tickets } = useSupportTickets();

  if (healthLoading) {
    return (
      <div className="flex items-center justify-center min-h-[400px]">
        <div className="w-10 h-10 border-4 border-primary-200 border-t-primary-600 rounded-full animate-spin" />
      </div>
    );
  }

  const expiringSubs =
    tenants?.data?.filter(
      (t) => t.subscriptionStatus === 'PAST_DUE' || t.subscriptionStatus === 'TRIAL'
    ).length ?? 0;
  const onlineGateways =
    devices?.data?.filter((d) => d.type === 'GATEWAY' && d.status === 'ONLINE').length ?? 0;
  const totalGateways = devices?.data?.filter((d) => d.type === 'GATEWAY').length ?? 0;
  const offlineGateways = totalGateways - onlineGateways;

  return (
    <div className="space-y-8">
      <div>
        <h1 className="text-2xl font-bold admin-heading mb-2">Nadzorna ploča</h1>
        <p className="text-gray-500 dark:text-gray-400">Pregled stanja centralne platforme</p>
      </div>

      {/* Stats Grid — every card here reads `?? 0`, so a failed health request would
          otherwise render an invented, reassuring all-zero platform. */}
      {healthIsError ? (
        <DataErrorState
          error={healthError}
          onRetry={() => refetchHealth()}
          testId="dashboard-health-error"
        />
      ) : (
        <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-4 gap-6">
          <StatCard
            title="Aktivni klijenti"
            value={health?.activeTenants ?? 0}
            trend={`+${health?.trialTenants ?? 0} probnih`}
            icon={Building2}
            color="blue"
          />
          <StatCard
            title="Pretplate na isteku"
            value={health?.subscriptionsExpiring ?? 0}
            trend={`${expiringSubs} tražite pažnju`}
            icon={Repeat}
            color="amber"
          />
          <StatCard
            title="Online gateways"
            value={`${onlineGateways} / ${totalGateways}`}
            trend={offlineGateways > 0 ? `${offlineGateways} offline` : 'Svi online'}
            icon={Monitor}
            color={offlineGateways > 0 ? 'amber' : 'green'}
          />
          <StatCard
            title="Upozorenja flote"
            value={health?.criticalFleetWarnings ?? 0}
            trend={
              health?.entitlementSyncFailures
                ? `${health.entitlementSyncFailures} grešaka sinhronizacije`
                : 'OK'
            }
            icon={AlertTriangle}
            color={health && health.criticalFleetWarnings > 0 ? 'red' : 'green'}
          />
        </div>
      )}

      {/* Quick tables */}
      <div className="grid grid-cols-1 lg:grid-cols-2 gap-6">
        {/* Recent tenants */}
        <div className="admin-card">
          <div className="p-4 border-b border-gray-200 dark:border-gray-700 flex items-center justify-between">
            <h2 className="text-lg font-semibold text-gray-900 dark:text-white">
              Nedavno dodani tenanti
            </h2>
            <a href="/tenants" className="text-sm text-primary-600 hover:underline">
              Svi →
            </a>
          </div>
          {tenantsIsError ? (
            <div className="p-4">
              <DataErrorState
                error={tenantsError}
                onRetry={() => refetchTenants()}
                testId="dashboard-tenants-error"
              />
            </div>
          ) : (
            <div className="overflow-x-auto">
              <table className="w-full">
                <thead>
                  <tr className="text-left text-sm text-gray-500 dark:text-gray-400">
                    <th className="p-4 font-medium">Klijent</th>
                    <th className="p-4 font-medium">Plan</th>
                    <th className="p-4 font-medium">Status</th>
                    <th className="p-4 font-medium">Važi do</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-gray-200 dark:divide-gray-700">
                  {tenants?.data?.slice(0, 5).map((t) => (
                    <tr key={t.id} className="hover:bg-gray-50 dark:hover:bg-gray-700/50">
                      <td className="p-4">
                        <p className="font-medium text-gray-900 dark:text-white">{t.displayName}</p>
                        <p className="text-xs text-gray-500 dark:text-gray-400">{t.slug}</p>
                      </td>
                      <td className="p-4 text-sm text-gray-600 dark:text-gray-300">{t.planName}</td>
                      <td className="p-4">
                        <StatusBadge status={t.subscriptionStatus} />
                      </td>
                      <td className="p-4 text-sm text-gray-600 dark:text-gray-300">
                        {t.validUntil ? formatDateTime(t.validUntil) : '—'}
                      </td>
                    </tr>
                  ))}
                  {(!tenants?.data || tenants.data.length === 0) && (
                    <tr>
                      <td colSpan={4} className="p-6 text-center text-gray-500 dark:text-gray-400">
                        Nema tenanta
                      </td>
                    </tr>
                  )}
                </tbody>
              </table>
            </div>
          )}
        </div>

        {/* Active alerts */}
        <div className="admin-card">
          <div className="p-4 border-b border-gray-200 dark:border-gray-700 flex items-center justify-between">
            <h2 className="text-lg font-semibold text-gray-900 dark:text-white">
              Aktivna upozorenja
            </h2>
            <a href="/health" className="text-sm text-primary-600 hover:underline">
              Detalji →
            </a>
          </div>
          <div className="p-4 space-y-3">
            {/* A green "no active alerts" tick is the worst possible thing to render when
                the health request failed — it is an all-clear we cannot actually vouch for. */}
            {healthIsError && (
              <div
                role="alert"
                data-testid="dashboard-alerts-unknown"
                className="p-3 bg-red-50 dark:bg-red-900/20 rounded-lg text-sm text-red-800 dark:text-red-300"
              >
                Stanje upozorenja nije poznato — podaci o zdravlju flote nisu učitani. Ovo nije
                potvrda da je sve u redu.
              </div>
            )}
            {health && health.criticalFleetWarnings > 0 && (
              <div className="flex items-start gap-3 p-3 bg-red-50 dark:bg-red-900/20 rounded-lg">
                <AlertTriangle className="w-5 h-5 text-red-600 dark:text-red-400 flex-shrink-0" />
                <div>
                  <p className="font-medium text-red-800 dark:text-red-200">
                    Kritična upozorenja flote
                  </p>
                  <p className="text-sm text-red-700 dark:text-red-300">
                    {health.criticalFleetWarnings} uređaja zahtijeva pažnju
                  </p>
                </div>
              </div>
            )}
            {health && health.entitlementSyncFailures > 0 && (
              <div className="flex items-start gap-3 p-3 bg-amber-50 dark:bg-amber-900/20 rounded-lg">
                <RefreshCw className="w-5 h-5 text-amber-600 dark:text-amber-400 flex-shrink-0" />
                <div>
                  <p className="font-medium text-amber-800 dark:text-amber-200">
                    Entitlement sinkronizacija
                  </p>
                  <p className="text-sm text-amber-700 dark:text-amber-300">
                    {health.entitlementSyncFailures} tenant-a ne ACK-ira snapshot
                  </p>
                </div>
              </div>
            )}
            {tickets && tickets.data && tickets.data.length > 0 && (
              <div className="flex items-start gap-3 p-3 bg-blue-50 dark:bg-blue-900/20 rounded-lg">
                <Headphones className="w-5 h-5 text-blue-600 dark:text-blue-400 flex-shrink-0" />
                <div>
                  <p className="font-medium text-blue-800 dark:text-blue-200">
                    Otvorena support tiketa{' '}
                    <span className="ml-1 text-[10px] font-bold uppercase tracking-wide text-amber-700 dark:text-amber-400">
                      mock
                    </span>
                  </p>
                  <p className="text-sm text-blue-700 dark:text-blue-300">
                    {
                      tickets.data.filter((t) => t.status === 'open' || t.status === 'in_progress')
                        .length
                    }{' '}
                    aktivnih
                  </p>
                </div>
              </div>
            )}
            {!healthIsError &&
              (!health ||
                (health.criticalFleetWarnings === 0 && health.entitlementSyncFailures === 0)) &&
              (!tickets || !tickets.data || tickets.data.length === 0) && (
                <div className="text-center py-8 text-gray-500 dark:text-gray-400">
                  <CheckCircle2 className="w-9 h-9 mx-auto text-emerald-500" />
                  <p className="mt-2">Nema aktivnih upozorenja</p>
                </div>
              )}
          </div>
        </div>
      </div>

      {/* Fleet snapshot */}
      <div className="admin-card">
        <div className="p-4 border-b border-gray-200 dark:border-gray-700 flex items-center justify-between">
          <h2 className="text-lg font-semibold text-gray-900 dark:text-white">
            Brzi pregled flote
          </h2>
          <a href="/devices" className="text-sm text-primary-600 hover:underline">
            Svi uređaji →
          </a>
        </div>
        {devicesIsError ? (
          <div className="p-4">
            <DataErrorState
              error={devicesError}
              onRetry={() => refetchDevices()}
              testId="dashboard-devices-error"
            />
          </div>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full">
              <thead>
                <tr className="text-left text-sm text-gray-500 dark:text-gray-400">
                  <th className="p-4 font-medium">Uređaj</th>
                  <th className="p-4 font-medium">Klijent / Lokacija</th>
                  <th className="p-4 font-medium">Tip</th>
                  <th className="p-4 font-medium">Verzija</th>
                  <th className="p-4 font-medium">Status</th>
                  <th className="p-4 font-medium">Zadnji heartbeat</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-gray-200 dark:divide-gray-700">
                {devices?.data?.slice(0, 10).map((d) => (
                  <tr key={d.id} className="hover:bg-gray-50 dark:hover:bg-gray-700/50">
                    <td className="p-4 font-mono text-sm text-gray-900 dark:text-white">
                      {d.displayName}
                    </td>
                    <td className="p-4 text-sm text-gray-600 dark:text-gray-300">
                      {d.tenantName} {d.locationName && `· ${d.locationName}`}
                    </td>
                    <td className="p-4 text-sm text-gray-600 dark:text-gray-300">{d.type}</td>
                    <td className="p-4 text-sm text-gray-600 dark:text-gray-300">
                      {d.appVersion ?? '—'}
                    </td>
                    <td className="p-4">
                      <span
                        className={cn(
                          'inline-flex items-center px-2.5 py-0.5 rounded-full text-xs font-medium',
                          fleetStatusClass(d.status)
                        )}
                      >
                        {d.status}
                      </span>
                    </td>
                    <td className="p-4 text-sm text-gray-500 dark:text-gray-400">
                      {d.lastHeartbeatAt ? formatRelative(d.lastHeartbeatAt) : 'nikada'}
                    </td>
                  </tr>
                ))}
                {(!devices?.data || devices.data.length === 0) && (
                  <tr>
                    <td colSpan={6} className="p-6 text-center text-gray-500 dark:text-gray-400">
                      Nema registriranih uređaja
                    </td>
                  </tr>
                )}
              </tbody>
            </table>
          </div>
        )}
      </div>
    </div>
  );
}
