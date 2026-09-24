'use client';

import type { LucideIcon } from 'lucide-react';
import {
  AlertTriangle,
  Building2,
  ClipboardList,
  Monitor,
  RefreshCw,
  Search,
  Store,
} from 'lucide-react';
import { useHealthSummary } from '@/hooks/useApi';
import { DataErrorState, DataLoadingState } from '@/components/DataState';
import { cn } from '@/lib/utils';

function StatCard({
  title,
  value,
  icon: Icon,
  color = 'primary',
  warning = false,
}: {
  title: string;
  value: string | number;
  icon: LucideIcon;
  color?: 'primary' | 'green' | 'amber' | 'red' | 'blue';
  warning?: boolean;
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
          <p
            className={cn(
              'text-2xl font-bold',
              warning ? 'text-red-600 dark:text-red-400' : 'text-gray-900 dark:text-white'
            )}
          >
            {value}
          </p>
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

function HealthRow({
  label,
  value,
  status = 'ok',
}: {
  label: string;
  value: string;
  status?: 'ok' | 'warn' | 'critical';
}) {
  const statusColors = {
    ok: 'text-green-600 dark:text-green-400',
    warn: 'text-amber-600 dark:text-amber-400',
    critical: 'text-red-600 dark:text-red-400',
  };
  return (
    <div className="flex items-center justify-between py-3 border-b border-gray-200 dark:border-gray-700 last:border-0">
      <span className="text-gray-600 dark:text-gray-300">{label}</span>
      <span className={cn('font-medium', statusColors[status])}>{value}</span>
    </div>
  );
}

export default function HealthPage() {
  const { data: health, isLoading, isError, error, refetch } = useHealthSummary();

  return (
    <div className="space-y-6">
      <div>
        <h1 className="text-2xl font-bold admin-heading">Stanje sistema</h1>
        <p className="text-gray-500 dark:text-gray-400">
          Pregled stanja cijele flote i ključnih metrika
        </p>
      </div>

      {isLoading ? (
        <DataLoadingState />
      ) : isError ? (
        // Every card on this page falls back to `?? 0`. On a failed request that reads
        // as "0 offline gateways, 0 critical warnings" — a green all-clear invented out
        // of nothing. Show the failure instead of the zeros.
        <DataErrorState error={error} onRetry={() => refetch()} testId="health-error" />
      ) : (
        <>
          {/* Key Metrics */}
          <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-4 gap-6">
            <StatCard
              title="Aktivni klijenti"
              value={health?.activeTenants ?? 0}
              icon={Building2}
              color="blue"
            />
            <StatCard
              title="Aktivne lokacije"
              value={health?.activeLocations ?? 0}
              icon={Store}
              color="green"
            />
            <StatCard
              title="Online gateways"
              value={`${health?.onlineGateways ?? 0} / ${(health?.onlineGateways ?? 0) + (health?.offlineGateways ?? 0)}`}
              icon={Monitor}
              color={(health?.offlineGateways ?? 0) > 0 ? 'amber' : 'green'}
              warning={(health?.offlineGateways ?? 0) > 0}
            />
            <StatCard
              title="Kritična upozorenja"
              value={health?.criticalFleetWarnings ?? 0}
              icon={AlertTriangle}
              color={(health?.criticalFleetWarnings ?? 0) > 0 ? 'red' : 'green'}
              warning={(health?.criticalFleetWarnings ?? 0) > 0}
            />
          </div>

          {/* Detailed breakdown */}
          <div className="grid grid-cols-1 lg:grid-cols-2 gap-6">
            <div className="admin-card p-6">
              <h2 className="text-lg font-semibold text-gray-900 dark:text-white mb-4">
                Pretplate
              </h2>
              <HealthRow label="Aktivne" value={String(health?.activeTenants ?? 0)} />
              <HealthRow label="Probne (Trial)" value={String(health?.trialTenants ?? 0)} />
              <HealthRow
                label="Na isteku / Past due"
                value={String(health?.subscriptionsExpiring ?? 0)}
                status="warn"
              />
              <HealthRow label="Istekle" value={String(health?.expired ?? 0)} status="critical" />
              <HealthRow
                label="Suspendirane"
                value={String(health?.suspended ?? 0)}
                status="critical"
              />
            </div>

            <div className="admin-card p-6">
              <h2 className="text-lg font-semibold text-gray-900 dark:text-white mb-4">Uređaji</h2>
              <HealthRow label="POS uređaji" value={String(health?.posDevices ?? 0)} />
              <HealthRow label="KDS uređaji" value={String(health?.kdsDevices ?? 0)} />
              <HealthRow
                label="Greške sinhronizacije licenci"
                value={String(health?.entitlementSyncFailures ?? 0)}
                status={health && health.entitlementSyncFailures > 0 ? 'critical' : 'ok'}
              />
            </div>

            <div className="admin-card p-6">
              <h2 className="text-lg font-semibold text-gray-900 dark:text-white mb-4">
                Brzine akcije
              </h2>
              <div className="space-y-2">
                <button className="w-full text-left px-4 py-3 bg-amber-50 dark:bg-amber-900/20 rounded-lg hover:bg-amber-100 dark:hover:bg-amber-900/30 transition-colors flex items-center gap-3">
                  <RefreshCw className="w-5 h-5 text-amber-600 dark:text-amber-400 flex-shrink-0" />
                  <div>
                    <p className="font-medium text-amber-800 dark:text-amber-200">
                      Prisilni entitlement pull
                    </p>
                    <p className="text-sm text-amber-700 dark:text-amber-300">
                      Svi gateway-i moraju povući najnoviji snapshot
                    </p>
                  </div>
                </button>
                <button className="w-full text-left px-4 py-3 bg-blue-50 dark:bg-blue-900/20 rounded-lg hover:bg-blue-100 dark:hover:bg-blue-900/30 transition-colors flex items-center gap-3">
                  <ClipboardList className="w-5 h-5 text-blue-600 dark:text-blue-400 flex-shrink-0" />
                  <div>
                    <p className="font-medium text-blue-800 dark:text-blue-200">
                      Generiši health report
                    </p>
                    <p className="text-sm text-blue-700 dark:text-blue-300">
                      CSV izvoz stanja cijele flote
                    </p>
                  </div>
                </button>
                <button className="w-full text-left px-4 py-3 bg-red-50 dark:bg-red-900/20 rounded-lg hover:bg-red-100 dark:hover:bg-red-900/30 transition-colors flex items-center gap-3">
                  <Search className="w-5 h-5 text-red-600 dark:text-red-400 flex-shrink-0" />
                  <div>
                    <p className="font-medium text-red-800 dark:text-red-200">
                      Provjeri stale revisions
                    </p>
                    <p className="text-sm text-red-700 dark:text-red-300">
                      Identificiraj tenant-e sa zastarjelim ACK-om
                    </p>
                  </div>
                </button>
              </div>
            </div>

            <div className="admin-card p-6">
              <h2 className="text-lg font-semibold text-gray-900 dark:text-white mb-4">
                Status distribucije verzija (placeholder)
              </h2>
              <div className="space-y-2 text-sm">
                <div className="flex justify-between text-gray-600 dark:text-gray-300">
                  <span>Gateway v1.6.0</span>
                  <span className="font-medium">65%</span>
                </div>
                <div className="flex justify-between text-gray-600 dark:text-gray-300">
                  <span>Gateway v1.5.x</span>
                  <span className="font-medium">25%</span>
                </div>
                <div className="flex justify-between text-gray-600 dark:text-gray-300">
                  <span>Gateway v1.4.x (staro)</span>
                  <span className="font-medium text-amber-600">10%</span>
                </div>
              </div>
            </div>
          </div>
        </>
      )}
    </div>
  );
}
