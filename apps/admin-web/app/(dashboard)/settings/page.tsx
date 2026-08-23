'use client';

import { FormEvent, useState } from 'react';
import { useAuthStore } from '@/stores/auth-store';
import { useSetTenantModuleEnabled, useTenant, useUpdateTenant } from '@/hooks';
import { PERMISSIONS } from '@/lib/permissions';
import { usePermission } from '@/components/PermissionGate';

/**
 * Modules a tenant's own admin is allowed to switch off locally, i.e. every
 * entry in the module registry (packages/module-registry/src/registry.ts) with
 * `tenant_toggle_allowed: true`. The registry is not a dependency of this app,
 * so the list is mirrored here; `tenancy`, `modules`, `subscription`,
 * `fiscalization` and `audit` are deliberately absent because the registry
 * forbids tenant-level toggling of those.
 */
const TENANT_TOGGLEABLE_MODULES: { key: string; name: string; warning?: string }[] = [
  {
    key: 'identity',
    name: 'Identitet i pristup',
    warning: 'Gašenjem ovog modula onemogućuje se prijava zaposlenika (uključujući vašu).',
  },
  { key: 'devices', name: 'Uređaji' },
  { key: 'catalog', name: 'Meni i katalog' },
  { key: 'orders', name: 'Narudžbe' },
  { key: 'payments', name: 'Plaćanja' },
  { key: 'cash', name: 'Blagajna' },
  { key: 'receipts', name: 'Računi' },
  { key: 'production', name: 'Kuhinjska priprema' },
  { key: 'inventory', name: 'Zalihe' },
  { key: 'procurement', name: 'Nabava' },
  { key: 'analytics', name: 'Analitika i izvještaji' },
  { key: 'notifications', name: 'Obavijesti' },
];

export default function SettingsPage() {
  const canManageSettings = usePermission(PERMISSIONS.SETTINGS_MANAGE);
  const canManageModules = usePermission(PERMISSIONS.TENANCY_MODULES_MANAGE);
  const permissionsLoaded = useAuthStore((s) => s.permissionsLoaded);

  if (!permissionsLoaded && !canManageSettings && !canManageModules) {
    return (
      <p role="status" className="py-8 text-center text-gray-500 dark:text-gray-400">
        Provjera ovlaštenja…
      </p>
    );
  }

  return (
    <div>
      <h1 className="mb-6 text-2xl font-bold text-gray-900 dark:text-white">Postavke</h1>
      <TenantProfileSection canEdit={canManageSettings} />
      {canManageModules ? (
        <ModuleTogglesSection />
      ) : (
        <section className="mt-6 rounded-lg bg-white p-6 shadow dark:bg-gray-800">
          <h2 className="mb-2 text-lg font-semibold text-gray-900 dark:text-white">Moduli</h2>
          <p className="text-sm text-gray-500 dark:text-gray-400">
            Za upravljanje modulima potrebno je ovlaštenje <code>tenancy.modules.manage</code>.
          </p>
        </section>
      )}
    </div>
  );
}

/** GET /tenants/:id is open to any authenticated caller; PUT needs `settings.manage`. */
function TenantProfileSection({ canEdit }: { canEdit: boolean }) {
  const tenantId = useAuthStore((s) => s.user?.tenantId ?? '');
  const tenantQuery = useTenant(tenantId, { enabled: Boolean(tenantId) });
  const updateTenant = useUpdateTenant();
  const [error, setError] = useState<string | null>(null);
  const [saved, setSaved] = useState(false);

  const tenant = tenantQuery.data;

  async function onSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setError(null);
    setSaved(false);
    const name = String(new FormData(event.currentTarget).get('name') ?? '').trim();
    if (!name) {
      setError('Naziv je obavezan.');
      return;
    }
    try {
      // UpdateTenantDto exposes only name / branding / status — `slug` is
      // immutable through this endpoint.
      await updateTenant.mutateAsync({ id: tenantId, data: { name } });
      setSaved(true);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Spremanje nije uspjelo.');
    }
  }

  return (
    <section
      className="rounded-lg bg-white p-6 shadow dark:bg-gray-800"
      aria-label="Podaci o organizaciji"
    >
      <h2 className="mb-4 text-lg font-semibold text-gray-900 dark:text-white">Organizacija</h2>

      {tenantQuery.isLoading ? (
        <p role="status" className="py-4 text-center text-gray-500">
          Učitavanje…
        </p>
      ) : tenantQuery.isError ? (
        <p role="alert" className="py-4 text-center text-red-600">
          Nije moguće učitati podatke o organizaciji
          {tenantQuery.error instanceof Error ? `: ${tenantQuery.error.message}` : '.'}
        </p>
      ) : !tenant ? (
        <p className="py-4 text-center text-gray-500">Nema podataka o organizaciji.</p>
      ) : (
        <form onSubmit={onSubmit} className="grid gap-4 md:grid-cols-2">
          <div className="flex flex-col">
            <label htmlFor="tenant-name" className="mb-1 text-xs text-gray-500 dark:text-gray-400">
              Naziv
            </label>
            <input
              id="tenant-name"
              name="name"
              defaultValue={tenant.name}
              disabled={!canEdit}
              required
              className="rounded border px-3 py-2 disabled:bg-gray-100 dark:border-gray-600 dark:bg-gray-900 dark:disabled:bg-gray-700"
            />
          </div>
          <div className="flex flex-col">
            <label htmlFor="tenant-slug" className="mb-1 text-xs text-gray-500 dark:text-gray-400">
              Slug (nepromjenjiv)
            </label>
            <input
              id="tenant-slug"
              value={tenant.slug}
              readOnly
              className="rounded border bg-gray-100 px-3 py-2 dark:border-gray-600 dark:bg-gray-700"
            />
          </div>
          <p className="text-sm text-gray-500 dark:text-gray-400 md:col-span-2">
            Status: <strong>{tenant.status === 'active' ? 'Aktivna' : 'Suspendirana'}</strong>
          </p>

          {error && (
            <p role="alert" className="text-sm text-red-600 md:col-span-2">
              {error}
            </p>
          )}
          {saved && (
            <p role="status" className="text-sm text-green-600 md:col-span-2">
              Spremljeno.
            </p>
          )}

          {canEdit ? (
            <div className="md:col-span-2">
              <button
                type="submit"
                disabled={updateTenant.isPending}
                className="rounded-lg bg-primary-600 px-4 py-2 text-sm font-medium text-white disabled:opacity-50 focus:outline-none focus-visible:ring-2 focus-visible:ring-primary-500"
              >
                {updateTenant.isPending ? 'Spremanje…' : 'Spremi'}
              </button>
            </div>
          ) : (
            <p className="text-sm text-gray-500 dark:text-gray-400 md:col-span-2">
              Za izmjenu je potrebno ovlaštenje <code>settings.manage</code>.
            </p>
          )}
        </form>
      )}
    </section>
  );
}

/**
 * PATCH /modules/:moduleKey (LOCAL TENANT DISABLE tier).
 *
 * cloud-api ships no GET for `tenant_module_settings`, so the current on/off
 * state of each module cannot be read back — this section therefore presents
 * two explicit actions per module instead of a checkbox that would have to
 * guess (and display) a state it does not know.
 */
function ModuleTogglesSection() {
  const setModuleEnabled = useSetTenantModuleEnabled();
  const [error, setError] = useState<string | null>(null);
  const [lastChange, setLastChange] = useState<string | null>(null);
  const [pendingKey, setPendingKey] = useState<string | null>(null);

  async function apply(moduleKey: string, name: string, enabled: boolean, warning?: string) {
    const question = enabled
      ? `Ponovno uključiti modul "${name}" za cijelu organizaciju?`
      : `Isključiti modul "${name}" za cijelu organizaciju?${warning ? `\n\n${warning}` : ''}`;
    if (!confirm(question)) return;

    setError(null);
    setLastChange(null);
    setPendingKey(moduleKey);
    try {
      await setModuleEnabled.mutateAsync({ moduleKey, data: { enabled, reason: 'admin-web' } });
      setLastChange(`Modul "${name}" je ${enabled ? 'uključen' : 'isključen'}.`);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Promjena modula nije uspjela.');
    } finally {
      setPendingKey(null);
    }
  }

  return (
    <section className="mt-6 rounded-lg bg-white p-6 shadow dark:bg-gray-800" aria-label="Moduli">
      <h2 className="mb-2 text-lg font-semibold text-gray-900 dark:text-white">Moduli</h2>
      <p className="mb-4 text-sm text-gray-500 dark:text-gray-400">
        Ovdje možete dobrovoljno isključiti modul koji vaš paket omogućuje. Ova postavka nikada ne
        može nadjačati ograničenja paketa ni odluku središnjeg administratora. Trenutno stanje nije
        prikazano jer ga poslužitelj ne izlaže putem API-ja.
      </p>

      {error && (
        <p role="alert" className="mb-3 text-sm text-red-600">
          {error}
        </p>
      )}
      {lastChange && (
        <p role="status" className="mb-3 text-sm text-green-600">
          {lastChange}
        </p>
      )}

      <ul className="divide-y divide-gray-100 dark:divide-gray-700" role="list">
        {TENANT_TOGGLEABLE_MODULES.map((module) => (
          <li key={module.key} className="flex flex-wrap items-center justify-between gap-3 py-3">
            <div>
              <p className="text-sm font-medium text-gray-900 dark:text-white">{module.name}</p>
              <p className="text-xs text-gray-400 dark:text-gray-500">{module.key}</p>
            </div>
            <div className="flex gap-2">
              <button
                type="button"
                disabled={pendingKey === module.key}
                onClick={() => apply(module.key, module.name, true)}
                className="rounded border border-gray-300 px-3 py-1.5 text-sm text-primary-600 disabled:opacity-50 focus:outline-none focus-visible:ring-2 focus-visible:ring-primary-500 dark:border-gray-600"
                aria-label={`Uključi modul ${module.name}`}
              >
                Uključi
              </button>
              <button
                type="button"
                disabled={pendingKey === module.key}
                onClick={() => apply(module.key, module.name, false, module.warning)}
                className="rounded border border-red-300 px-3 py-1.5 text-sm text-red-600 disabled:opacity-50 focus:outline-none focus-visible:ring-2 focus-visible:ring-red-500"
                aria-label={`Isključi modul ${module.name}`}
              >
                Isključi
              </button>
            </div>
          </li>
        ))}
      </ul>
    </section>
  );
}
