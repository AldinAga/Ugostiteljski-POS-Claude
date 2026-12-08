'use client';

import { useState } from 'react';
import { useSetTenantModuleEnabled } from '@/hooks';
import type { TenantModuleSetting } from '@/types';

export interface ModuleInfo {
  key: string;
  name: string;
  dependencies: string[];
  /** registry `tenant_toggle_allowed`; false means the tenant can never switch it off. */
  toggleAllowed: boolean;
  warning?: string;
}

/**
 * Mirror of packages/module-registry/src/registry.ts (not a dependency of this
 * app): key, dependencies and `tenant_toggle_allowed`. Names are Serbian.
 */
export const MODULES: ModuleInfo[] = [
  {
    key: 'identity',
    name: 'Identitet i pristup',
    dependencies: ['tenancy'],
    toggleAllowed: true,
    warning: 'Gašenjem ovog modula onemogućava se prijava zaposlenika (uključujući vašu).',
  },
  { key: 'tenancy', name: 'Organizacija', dependencies: [], toggleAllowed: false },
  { key: 'devices', name: 'Uređaji', dependencies: ['identity', 'tenancy'], toggleAllowed: true },
  { key: 'modules', name: 'Upravljanje modulima', dependencies: ['tenancy'], toggleAllowed: false },
  {
    key: 'subscription',
    name: 'Pretplata i naplata',
    dependencies: ['tenancy'],
    toggleAllowed: false,
  },
  { key: 'catalog', name: 'Meni i katalog', dependencies: ['identity'], toggleAllowed: true },
  { key: 'orders', name: 'Narudžbe', dependencies: ['catalog', 'identity'], toggleAllowed: true },
  { key: 'payments', name: 'Plaćanja', dependencies: ['orders'], toggleAllowed: true },
  { key: 'cash', name: 'Blagajna', dependencies: ['payments', 'identity'], toggleAllowed: true },
  { key: 'receipts', name: 'Računi', dependencies: ['orders', 'payments'], toggleAllowed: true },
  {
    key: 'production',
    name: 'Kuhinjska priprema',
    dependencies: ['orders', 'catalog'],
    toggleAllowed: true,
  },
  { key: 'inventory', name: 'Zalihe', dependencies: ['catalog'], toggleAllowed: true },
  {
    key: 'procurement',
    name: 'Nabava',
    dependencies: ['inventory', 'catalog'],
    toggleAllowed: true,
  },
  {
    key: 'fiscalization',
    name: 'Fiskalizacija',
    dependencies: ['receipts', 'payments'],
    toggleAllowed: false,
  },
  {
    key: 'analytics',
    name: 'Analitika i izveštaji',
    dependencies: ['orders', 'catalog'],
    toggleAllowed: true,
  },
  { key: 'notifications', name: 'Obaveštenja', dependencies: ['identity'], toggleAllowed: true },
  { key: 'audit', name: 'Revizorski trag', dependencies: ['identity'], toggleAllowed: false },
  {
    key: 'delivery',
    name: 'Dostava (Wolt/Glovo)',
    dependencies: ['orders', 'catalog'],
    toggleAllowed: true,
  },
];

const nameOf = (key: string) => MODULES.find((m) => m.key === key)?.name ?? key;

// The server only reports tenant_module_settings rows from the PATCH response.
const SOURCE_LABEL: Record<string, string> = { tenant_admin: 'Vlasnik lokala' };

export function ModuleTogglesSection({ copy }: { copy: { intro: string; errorFallback: string } }) {
  const setModuleEnabled = useSetTenantModuleEnabled();
  const [error, setError] = useState<string | null>(null);
  const [pendingKey, setPendingKey] = useState<string | null>(null);
  // Last PATCH response per module; the only state the API ever returns.
  const [settings, setSettings] = useState<Record<string, TenantModuleSetting>>({});

  async function apply(m: ModuleInfo, enabled: boolean) {
    const question = enabled
      ? `Ponovo uključiti modul "${m.name}" za celu organizaciju?`
      : `Isključiti modul "${m.name}" za celu organizaciju?${m.warning ? `\n\n${m.warning}` : ''}`;
    if (!confirm(question)) return;

    setError(null);
    setPendingKey(m.key);
    try {
      const row = await setModuleEnabled.mutateAsync({
        moduleKey: m.key,
        data: { enabled, reason: 'admin-web' },
      });
      setSettings((prev) => ({ ...prev, [m.key]: row }));
    } catch (err) {
      setError(err instanceof Error ? err.message : copy.errorFallback);
    } finally {
      setPendingKey(null);
    }
  }

  return (
    <section className="mt-6 admin-card p-6" aria-label="Moduli">
      <h2 className="mb-2 text-lg font-semibold text-gray-900 dark:text-white">Moduli</h2>
      <p className="mb-4 text-sm text-gray-500 dark:text-gray-400">{copy.intro}</p>

      {error && (
        <p role="alert" className="mb-3 text-sm text-red-600">
          {error}
        </p>
      )}

      <ul className="divide-y divide-gray-100 dark:divide-gray-700" role="list">
        {MODULES.map((m) => {
          const s = settings[m.key];
          const busy = pendingKey === m.key;
          return (
            <li
              key={m.key}
              data-testid={`module-${m.key}`}
              className="flex flex-wrap items-start justify-between gap-3 py-3"
            >
              <div className="min-w-0 space-y-0.5">
                <p className="text-sm font-medium text-gray-900 dark:text-white">{m.name}</p>
                <p className="text-xs text-gray-500 dark:text-gray-400">{m.key}</p>
                <p className="text-xs text-gray-500 dark:text-gray-400">
                  Zavisi od: {m.dependencies.length ? m.dependencies.map(nameOf).join(', ') : '—'}
                </p>
                <p className="text-xs text-gray-700 dark:text-gray-300">
                  Status:{' '}
                  {s ? (s.enabled ? 'UKLJUČEN' : 'ISKLJUČEN') : 'nepoznato (server ga ne izlaže)'}
                </p>
                {m.toggleAllowed ? (
                  s && (
                    <p className="text-xs text-gray-500 dark:text-gray-400">
                      Lokalno podešavanje: {s.enabled ? 'Uključeno' : 'Isključeno'}. Poslednja
                      promena: {new Date(s.setAt).toLocaleString('sr-Latn-RS')}, izvor:{' '}
                      {SOURCE_LABEL[s.setByActorType] ?? s.setByActorType}
                      {s.reason ? `, razlog: ${s.reason}` : ''}
                    </p>
                  )
                ) : (
                  <p className="text-xs text-amber-700 dark:text-amber-400">
                    Lokalno podešavanje: —. Razlog: modulom upravlja centralni sistem, lokalno
                    isključivanje nije dozvoljeno.
                  </p>
                )}
              </div>
              {m.toggleAllowed ? (
                <div className="flex gap-2">
                  <button
                    type="button"
                    disabled={busy}
                    onClick={() => apply(m, true)}
                    className="rounded border border-gray-300 px-3 py-1.5 text-sm text-primary-600 disabled:opacity-50 focus:outline-none focus-visible:ring-2 focus-visible:ring-primary-600 dark:focus-visible:ring-primary-500 dark:border-gray-600"
                    aria-label={`Uključi modul ${m.name}`}
                  >
                    Uključi
                  </button>
                  <button
                    type="button"
                    disabled={busy}
                    onClick={() => apply(m, false)}
                    className="rounded border border-red-300 px-3 py-1.5 text-sm text-red-600 disabled:opacity-50 focus:outline-none focus-visible:ring-2 focus-visible:ring-red-500"
                    aria-label={`Isključi modul ${m.name}`}
                  >
                    Isključi
                  </button>
                </div>
              ) : (
                <button
                  type="button"
                  disabled
                  aria-label={`Modul ${m.name} je zaključan centralnim sistemom`}
                  className="rounded border border-gray-300 px-3 py-1.5 text-sm text-gray-500 opacity-70 dark:border-gray-600"
                >
                  ZAKLJUČANO
                </button>
              )}
            </li>
          );
        })}
      </ul>
    </section>
  );
}
