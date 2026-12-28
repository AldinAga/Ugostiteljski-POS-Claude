'use client';

import { useState } from 'react';
import { QueryErrorNotice } from '@/components/QueryErrorNotice';
import { WriteLock } from '@/components/licence/WriteLock';
import { useSetTenantModuleEnabled } from '@/hooks';
import { useInvalidateModules, useModuleAudit, useModules } from '@/hooks/useModules';
import type { ModuleEffectiveReason, TenantModuleState } from '@/types/modules';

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
    warning: 'Gašenjem ovog modula onemogućava se prijava radnika (uključujući vašu).',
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

const REASON_LABEL: Record<ModuleEffectiveReason, string> = {
  not_in_licence: 'Nije u licenci',
  dependency_not_in_licence: 'Zavisni modul nije u licenci',
  disabled_by_tenant: 'Isključio vlasnik lokala',
  dependency_disabled_by_tenant: 'Zavisni modul je isključen',
};

const SOURCE_LABEL: Record<string, string> = { tenant_admin: 'Vlasnik lokala' };
const sourceLabel = (s: string) => SOURCE_LABEL[s] ?? s;

const fmt = (iso: string) => new Date(iso).toLocaleString('sr-Latn-RS');
const isOn = (m: TenantModuleState) => m.effectiveState === true || m.effectiveState === 'enabled';

const PAGE = 50;

function ModuleHistory({ moduleKey }: { moduleKey: string }) {
  const [offset, setOffset] = useState(0);
  const q = useModuleAudit(moduleKey, PAGE, offset, true);
  const rows = q.data?.data ?? [];
  const total = q.data?.total ?? 0;

  return (
    <div
      role="region"
      aria-label={`Istorija promena: ${nameOf(moduleKey)}`}
      className="basis-full rounded border border-gray-200 p-3 text-xs dark:border-gray-700"
    >
      {q.isLoading && (
        <p role="status" className="text-gray-500 dark:text-gray-400">
          Učitavanje istorije…
        </p>
      )}
      {q.isError && (
        <QueryErrorNotice error={q.error}>
          <p role="alert" className="text-red-600 dark:text-red-400">
            Istorija nije učitana.{' '}
            <button
              type="button"
              onClick={() => q.refetch()}
              className="inline-flex min-h-11 items-center underline"
            >
              Pokušaj ponovo
            </button>
          </p>
        </QueryErrorNotice>
      )}
      {q.isSuccess && rows.length === 0 && (
        <p className="text-gray-500 dark:text-gray-400">Nema zabeleženih promena.</p>
      )}
      {rows.length > 0 && (
        <ul className="space-y-1 text-gray-700 dark:text-gray-300">
          {rows.map((r) => {
            const after = r.after ?? {};
            const enabled = after.enabled;
            const reason = typeof after.reason === 'string' ? after.reason : null;
            return (
              <li key={r.id}>
                {fmt(r.createdAt)}:{' '}
                {enabled === true ? 'uključen' : enabled === false ? 'isključen' : r.action}, izvor:{' '}
                {sourceLabel(r.actorType)}
                {reason ? `, razlog: ${reason}` : ''}
              </li>
            );
          })}
        </ul>
      )}
      {total > PAGE && (
        <div className="mt-2 flex items-center gap-2 text-gray-600 dark:text-gray-400">
          <button
            type="button"
            disabled={offset === 0}
            onClick={() => setOffset(Math.max(0, offset - PAGE))}
            className="min-h-11 rounded border border-gray-300 px-3 py-1 disabled:opacity-50 dark:border-gray-600"
          >
            Prethodna
          </button>
          <span>
            {offset + 1}–{Math.min(offset + PAGE, total)} od {total}
          </span>
          <button
            type="button"
            disabled={offset + PAGE >= total}
            onClick={() => setOffset(offset + PAGE)}
            className="min-h-11 rounded border border-gray-300 px-3 py-1 disabled:opacity-50 dark:border-gray-600"
          >
            Sledeća
          </button>
        </div>
      )}
    </div>
  );
}

export function ModuleTogglesSection({ copy }: { copy: { intro: string; errorFallback: string } }) {
  const setModuleEnabled = useSetTenantModuleEnabled();
  const invalidate = useInvalidateModules();
  const modulesQuery = useModules();
  const [error, setError] = useState<string | null>(null);
  const [pendingKey, setPendingKey] = useState<string | null>(null);
  const [historyKey, setHistoryKey] = useState<string | null>(null);

  async function apply(m: TenantModuleState, enabled: boolean) {
    const info = MODULES.find((x) => x.key === m.key);
    const question = enabled
      ? `Ponovo uključiti modul "${m.name}" za celu organizaciju?`
      : `Isključiti modul "${m.name}" za celu organizaciju?${info?.warning ? `\n\n${info.warning}` : ''}`;
    if (!confirm(question)) return;

    setError(null);
    setPendingKey(m.key);
    try {
      await setModuleEnabled.mutateAsync({
        moduleKey: m.key,
        data: { enabled, reason: 'admin-web' },
      });
      await invalidate();
    } catch (err) {
      setError(err instanceof Error ? err.message : copy.errorFallback);
    } finally {
      setPendingKey(null);
    }
  }

  const modules = modulesQuery.data?.data ?? [];

  return (
    <section className="mt-6 admin-card p-6" aria-label="Moduli">
      <h2 className="mb-2 text-lg font-semibold text-gray-900 dark:text-white">Moduli</h2>
      <p className="mb-4 text-sm text-gray-500 dark:text-gray-400">{copy.intro}</p>

      {error && (
        <p role="alert" className="mb-3 text-sm text-red-600 dark:text-red-400">
          {error}
        </p>
      )}
      {modulesQuery.isLoading && (
        <p role="status" className="text-sm text-gray-500 dark:text-gray-400">
          Učitavanje modula…
        </p>
      )}
      {modulesQuery.isError && (
        <QueryErrorNotice error={modulesQuery.error}>
          <p role="alert" className="text-sm text-red-600 dark:text-red-400">
            Moduli nisu učitani.{' '}
            <button
              type="button"
              onClick={() => modulesQuery.refetch()}
              className="inline-flex min-h-11 items-center underline"
            >
              Pokušaj ponovo
            </button>
          </p>
        </QueryErrorNotice>
      )}

      <ul className="divide-y divide-gray-100 dark:divide-gray-700" role="list">
        {modules.map((m) => {
          const busy = pendingKey === m.key;
          const locked = m.centralLock.locked || !m.tenantToggleAllowed;
          const deps = MODULES.find((x) => x.key === m.key)?.dependencies ?? [];
          const lockReason =
            m.centralLock.reason ??
            (m.tenantToggleAllowed
              ? null
              : 'modulom upravlja centralni sistem, lokalno isključivanje nije dozvoljeno');
          return (
            <li
              key={m.key}
              data-testid={`module-${m.key}`}
              className="flex flex-wrap items-start justify-between gap-3 py-3"
            >
              <div className="min-w-0 space-y-0.5">
                <p className="text-sm font-medium text-gray-900 dark:text-white">{m.name}</p>
                <p className="text-xs text-gray-500 dark:text-gray-400">{m.key}</p>
                <p className="text-xs text-gray-700 dark:text-gray-300">
                  Status: {isOn(m) ? 'UKLJUČEN' : 'ISKLJUČEN'}
                  {m.effectiveReason ? `. Razlog: ${REASON_LABEL[m.effectiveReason]}` : ''}
                </p>
                <p className="text-xs text-gray-500 dark:text-gray-400">
                  Licenca: {m.entitlement.allowed ? 'Dozvoljeno' : 'Nije dozvoljeno'}
                  {m.entitlement.licenceState ? ` (${m.entitlement.licenceState})` : ''}
                </p>
                <p className="text-xs text-gray-500 dark:text-gray-400">
                  Zavisnosti: {m.dependenciesSatisfied ? 'ispunjene' : 'nisu ispunjene'}
                  {deps.length ? ` (${deps.map(nameOf).join(', ')})` : ''}
                </p>
                <p className="text-xs text-gray-500 dark:text-gray-400">
                  Aktivan na lokacija: {m.activeLocationIds.length}
                </p>
                <p className="text-xs text-gray-500 dark:text-gray-400">
                  Lokalno podešavanje:{' '}
                  {m.localEnabled === null ? '—' : m.localEnabled ? 'Uključeno' : 'Isključeno'}
                  {m.localReason ? `, razlog: ${m.localReason}` : ''}
                </p>
                <p className="text-xs text-gray-500 dark:text-gray-400">
                  Poslednja promena: {m.lastChangedAt ? fmt(m.lastChangedAt) : '—'}, izvor:{' '}
                  {m.lastChangedSource ? sourceLabel(m.lastChangedSource) : '—'}
                </p>
                {locked && lockReason && (
                  <p className="text-xs text-amber-700 dark:text-amber-400">Razlog: {lockReason}</p>
                )}
              </div>
              <div className="flex gap-2">
                {locked ? (
                  <button
                    type="button"
                    disabled
                    aria-label={`Modul ${m.name} je zaključan centralnim sistemom`}
                    className="rounded border border-gray-300 px-3 py-1.5 text-sm text-gray-500 dark:border-gray-600 dark:text-gray-400"
                  >
                    ZAKLJUČANO
                  </button>
                ) : (
                  <WriteLock>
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
                      className="rounded border border-red-300 px-3 py-1.5 text-sm text-red-600 disabled:opacity-50 focus:outline-none focus-visible:ring-2 focus-visible:ring-red-500 dark:text-red-400"
                      aria-label={`Isključi modul ${m.name}`}
                    >
                      Isključi
                    </button>
                  </WriteLock>
                )}
                <button
                  type="button"
                  aria-expanded={historyKey === m.key}
                  aria-label={`Istorija promena modula ${m.name}`}
                  onClick={() => setHistoryKey(historyKey === m.key ? null : m.key)}
                  className="rounded border border-gray-300 px-3 py-1.5 text-sm text-gray-700 focus:outline-none focus-visible:ring-2 focus-visible:ring-primary-600 dark:border-gray-600 dark:text-gray-300"
                >
                  Istorija
                </button>
              </div>
              {historyKey === m.key && <ModuleHistory moduleKey={m.key} />}
            </li>
          );
        })}
      </ul>
    </section>
  );
}
