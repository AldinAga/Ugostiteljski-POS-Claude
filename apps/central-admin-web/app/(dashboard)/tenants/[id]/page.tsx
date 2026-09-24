'use client';

import Link from 'next/link';
import { useParams } from 'next/navigation';
import { useState } from 'react';
import { ArrowLeft } from 'lucide-react';
import {
  useDevices,
  useLocations,
  useTenant,
  useTenantModules,
  useUpdateTenantTechnicalStatus,
} from '@/hooks/useApi';
import { DataErrorState, DataLoadingState } from '@/components/DataState';
import { formatDateTime } from '@/lib/format';
import {
  fleetStatusClass,
  subscriptionStatusClass,
  technicalStatusClass,
} from '@/lib/status-styles';
import {
  TECHNICAL_STATUS_LABEL,
  fleetStatusLabel,
  moduleLabel,
  subscriptionStatusLabel,
  technicalStatusLabel,
} from '@/lib/status-labels';
import { cn } from '@/lib/utils';
import type { TechnicalStatus } from '@/types';

function Badge({ label, classes }: { label: string; classes?: string }) {
  return (
    <span
      className={cn(
        'inline-flex items-center rounded-full px-2.5 py-0.5 text-xs font-medium',
        classes
      )}
    >
      {label}
    </span>
  );
}

function Field({ label, value, mono }: { label: string; value: React.ReactNode; mono?: boolean }) {
  return (
    <div className="flex justify-between gap-4 py-2 text-sm [&+&]:border-t [&+&]:border-gray-100 dark:[&+&]:border-gray-700">
      <span className="shrink-0 text-gray-500 dark:text-gray-400">{label}</span>
      <span
        className={cn(
          'text-right text-gray-900 dark:text-white break-all',
          mono && 'font-mono text-xs'
        )}
      >
        {value ?? '—'}
      </span>
    </div>
  );
}

export default function TenantDetailPage() {
  const params = useParams<{ id: string }>();
  const id = params?.id ?? '';

  const tenantQuery = useTenant(id);
  const locationsQuery = useLocations(id, undefined, { page: 1, pageSize: 50 });
  const devicesQuery = useDevices(id, { page: 1, pageSize: 50 });
  const modulesQuery = useTenantModules(id);
  const updateStatus = useUpdateTenantTechnicalStatus();
  const [statusError, setStatusError] = useState<string | null>(null);

  if (tenantQuery.isLoading) return <DataLoadingState />;
  if (tenantQuery.isError) {
    return (
      <DataErrorState
        error={tenantQuery.error}
        onRetry={() => tenantQuery.refetch()}
        testId="tenant-detail-error"
      />
    );
  }

  const tenant = tenantQuery.data;
  if (!tenant) {
    return (
      <div className="space-y-4">
        <Link href="/tenants" className="inline-flex items-center gap-1 text-sm text-primary-600">
          <ArrowLeft className="h-4 w-4" /> Nazad na klijente
        </Link>
        <p className="text-gray-500 dark:text-gray-400">Klijent nije pronađen.</p>
      </div>
    );
  }

  async function onTechnicalStatusChange(next: TechnicalStatus) {
    if (!tenant || next === tenant.technicalStatus) return;
    setStatusError(null);
    try {
      await updateStatus.mutateAsync({ id: tenant.id, technicalStatus: next });
    } catch (err) {
      setStatusError(err instanceof Error ? err.message : 'Promjena statusa nije uspjela.');
    }
  }

  const locations = locationsQuery.data?.data ?? [];
  const devices = devicesQuery.data?.data ?? [];
  const modules = modulesQuery.data ?? [];

  return (
    <div className="space-y-6">
      <div>
        <Link
          href="/tenants"
          className="mb-3 inline-flex items-center gap-1 text-sm text-primary-600 hover:underline"
        >
          <ArrowLeft className="h-4 w-4" /> Nazad na klijente
        </Link>
        <div className="flex flex-wrap items-start justify-between gap-4">
          <div>
            <h1 className="text-2xl font-bold admin-heading">{tenant.displayName}</h1>
            <p className="text-sm text-gray-500 dark:text-gray-400">
              {tenant.slug} · <span className="font-mono text-xs">{tenant.id}</span>
            </p>
          </div>
          <div className="flex flex-wrap gap-2">
            <Badge
              label={`Pretplata: ${subscriptionStatusLabel(tenant.subscriptionStatus)}`}
              classes={subscriptionStatusClass(tenant.subscriptionStatus)}
            />
            <Badge
              label={`Status: ${technicalStatusLabel(tenant.technicalStatus)}`}
              classes={technicalStatusClass(tenant.technicalStatus)}
            />
          </div>
        </div>
      </div>

      <div className="grid gap-6 lg:grid-cols-3">
        <section className="admin-card p-5" aria-label="Pravni podaci">
          <h2 className="mb-2 font-semibold text-gray-900 dark:text-white">Pravni podaci</h2>
          <Field label="Pravni naziv" value={tenant.legalName} />
          <Field label="PIB" value={tenant.taxIdentifier} mono />
          <Field label="Matični broj" value={tenant.registrationNumber} mono />
          <Field label="Kontakt e-mail" value={tenant.primaryContactEmail} />
          <Field label="Kontakt telefon" value={tenant.primaryContactPhone} />
        </section>

        <section className="admin-card p-5" aria-label="Pretplata">
          <h2 className="mb-2 font-semibold text-gray-900 dark:text-white">Pretplata</h2>
          <Field label="Plan" value={tenant.planName} />
          <Field label="Status" value={subscriptionStatusLabel(tenant.subscriptionStatus)} />
          <Field
            label="Važi do"
            value={tenant.validUntil ? formatDateTime(tenant.validUntil) : null}
          />
          <Field label="Valuta" value={tenant.defaultCurrency} />
          <Field label="Vremenska zona" value={tenant.defaultTimezone} />
          <p className="mt-3 text-xs text-gray-500 dark:text-gray-400">
            Promjena plana, suspenzija i produženje rade se na stranici{' '}
            <Link href="/subscriptions" className="text-primary-600 hover:underline">
              Pretplate
            </Link>
            .
          </p>
        </section>

        <section className="admin-card p-5" aria-label="Tehnički status">
          <h2 className="mb-2 font-semibold text-gray-900 dark:text-white">Tehnički status</h2>
          <label htmlFor="technical-status" className="mb-1 block text-xs text-gray-500">
            Status naloga na platformi
          </label>
          <select
            id="technical-status"
            value={tenant.technicalStatus}
            disabled={updateStatus.isPending}
            onChange={(e) => onTechnicalStatusChange(e.target.value as TechnicalStatus)}
            className="w-full rounded-lg border border-gray-300 bg-white px-3 py-2 text-sm dark:border-gray-600 dark:bg-gray-800 dark:text-white"
          >
            {(Object.keys(TECHNICAL_STATUS_LABEL) as TechnicalStatus[]).map((s) => (
              <option key={s} value={s}>
                {TECHNICAL_STATUS_LABEL[s]}
              </option>
            ))}
          </select>
          {statusError && (
            <p role="alert" className="mt-2 text-sm text-red-600">
              {statusError}
            </p>
          )}
          <div className="mt-3">
            <Field label="Lokacija" value={tenant.locationCount} />
            <Field label="Uređaja" value={tenant.deviceCount} />
            <Field label="Kreiran" value={formatDateTime(tenant.createdAt)} />
            <Field label="Izmijenjen" value={formatDateTime(tenant.updatedAt)} />
          </div>
        </section>
      </div>

      <section className="admin-card overflow-hidden" aria-label="Lokacije">
        <h2 className="p-5 pb-3 font-semibold text-gray-900 dark:text-white">
          Lokacije ({locationsQuery.data?.total ?? locations.length})
        </h2>
        {locationsQuery.isLoading ? (
          <DataLoadingState />
        ) : locations.length === 0 ? (
          <p className="px-5 pb-5 text-sm text-gray-500">Nema lokacija.</p>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-left text-sm">
              <thead className="bg-gray-50 text-gray-500 dark:bg-gray-700/50 dark:text-gray-400">
                <tr>
                  <th className="p-3 font-medium">Naziv</th>
                  <th className="p-3 font-medium">Grad</th>
                  <th className="p-3 font-medium">Status</th>
                  <th className="p-3 font-medium">Gateway</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-gray-200 dark:divide-gray-700">
                {locations.map((l) => (
                  <tr key={l.id}>
                    <td className="p-3 text-gray-900 dark:text-white">{l.displayName}</td>
                    <td className="p-3 text-gray-600 dark:text-gray-300">{l.city ?? '—'}</td>
                    <td className="p-3">
                      <Badge
                        label={technicalStatusLabel(l.technicalStatus)}
                        classes={technicalStatusClass(l.technicalStatus)}
                      />
                    </td>
                    <td className="p-3">
                      {l.gatewayStatus ? (
                        <Badge
                          label={fleetStatusLabel(l.gatewayStatus)}
                          classes={fleetStatusClass(l.gatewayStatus)}
                        />
                      ) : (
                        '—'
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>

      <section className="admin-card overflow-hidden" aria-label="Uređaji">
        <h2 className="p-5 pb-3 font-semibold text-gray-900 dark:text-white">
          Uređaji ({devicesQuery.data?.total ?? devices.length})
        </h2>
        {devicesQuery.isLoading ? (
          <DataLoadingState />
        ) : devices.length === 0 ? (
          <p className="px-5 pb-5 text-sm text-gray-500">Nema uparenih uređaja.</p>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-left text-sm">
              <thead className="bg-gray-50 text-gray-500 dark:bg-gray-700/50 dark:text-gray-400">
                <tr>
                  <th className="p-3 font-medium">Naziv</th>
                  <th className="p-3 font-medium">Tip</th>
                  <th className="p-3 font-medium">Lokacija</th>
                  <th className="p-3 font-medium">Status</th>
                  <th className="p-3 font-medium">Posljednji signal</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-gray-200 dark:divide-gray-700">
                {devices.map((d) => (
                  <tr key={d.id}>
                    <td className="p-3 text-gray-900 dark:text-white">{d.displayName}</td>
                    <td className="p-3 text-gray-600 dark:text-gray-300">{d.type}</td>
                    <td className="p-3 text-gray-600 dark:text-gray-300">{d.locationName ?? '—'}</td>
                    <td className="p-3">
                      <Badge label={fleetStatusLabel(d.status)} classes={fleetStatusClass(d.status)} />
                    </td>
                    <td className="p-3 text-gray-600 dark:text-gray-300">
                      {d.lastHeartbeatAt ? formatDateTime(d.lastHeartbeatAt) : '—'}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>

      <section className="admin-card overflow-hidden" aria-label="Moduli">
        <h2 className="p-5 pb-3 font-semibold text-gray-900 dark:text-white">Moduli</h2>
        {modulesQuery.isLoading ? (
          <DataLoadingState />
        ) : modules.length === 0 ? (
          <p className="px-5 pb-5 text-sm text-gray-500">Nema podataka o modulima.</p>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-left text-sm">
              <thead className="bg-gray-50 text-gray-500 dark:bg-gray-700/50 dark:text-gray-400">
                <tr>
                  <th className="p-3 font-medium">Modul</th>
                  <th className="p-3 font-medium">Po planu</th>
                  <th className="p-3 font-medium">Ručna izmjena</th>
                  <th className="p-3 font-medium">Stvarno stanje</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-gray-200 dark:divide-gray-700">
                {modules.map((m) => (
                  <tr key={m.moduleKey}>
                    <td className="p-3 text-gray-900 dark:text-white">
                      {moduleLabel(m.moduleKey, m.moduleName)}
                    </td>
                    <td className="p-3 text-gray-600 dark:text-gray-300">
                      {m.planValue ? 'Uključen' : 'Isključen'}
                    </td>
                    <td className="p-3 text-gray-600 dark:text-gray-300">
                      {m.tenantOverride === null ? '—' : m.tenantOverride ? 'Uključen' : 'Isključen'}
                    </td>
                    <td className="p-3">
                      <Badge
                        label={m.effective ? 'Aktivan' : 'Neaktivan'}
                        classes={
                          m.effective
                            ? 'bg-green-100 text-green-800 dark:bg-green-900/40 dark:text-green-300'
                            : 'bg-gray-100 text-gray-600 dark:bg-gray-700 dark:text-gray-300'
                        }
                      />
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
        <p className="px-5 pb-5 text-xs text-gray-500 dark:text-gray-400">
          Ručno uključivanje/isključivanje modula radi se na stranici{' '}
          <Link href="/modules" className="text-primary-600 hover:underline">
            Moduli
          </Link>
          .
        </p>
      </section>
    </div>
  );
}
