'use client';

import { FormEvent, useRef, useState } from 'react';
import { PageHeader } from '@/components/PageHeader';
import { WriteLock, WriteLockNotice } from '@/components/licence/WriteLock';
import { usePermission } from '@/components/PermissionGate';
import { QueryErrorNotice } from '@/components/QueryErrorNotice';
import { useConfirm } from '@/components/ConfirmDialog';
import { useCreateMcpKey, useMcpKeys, useRevokeMcpKey } from '@/hooks/useMcpKeys';
import { copyText, selectElementText } from '@/lib/clipboard';
import {
  EXPIRY_DAYS_DEFAULT,
  EXPIRY_DAYS_MAX,
  KEY_NEVER_COPY,
  SCOPE_COPY,
  SCOPE_LABEL,
  STATUS_LABEL,
  formatKeyDate,
  mcpKeyStatus,
  parseExpiryDays,
} from '@/lib/mcpKeys';
import { PERMISSIONS } from '@/lib/permissions';
import { useAuthStore } from '@/stores/auth-store';
import type { CreatedMcpKey, McpKeyScope } from '@/types/mcpKeys';

const SCOPES: McpKeyScope[] = ['read', 'write'];

const STATUS_STYLE = {
  active: 'bg-green-100 text-green-800 dark:bg-green-900 dark:text-green-200',
  expired: 'bg-amber-100 text-amber-800 dark:bg-amber-900 dark:text-amber-200',
  revoked: 'bg-gray-200 text-gray-700 dark:bg-gray-700 dark:text-gray-200',
} as const;

const isForbidden = (e: unknown) => (e as { status?: number } | null)?.status === 403;

/**
 * Automation keys for the MCP server. The routes are owner only on the server (403 for everyone
 * else); the page shows the same message for a 403 and gates the menu by `tenancy.roles.manage`,
 * the key the routes carry, because the client does not know the system role.
 *
 * The full key exists in one place: this component's state, right after creation. It is never put
 * in localStorage, the URL or the console, and the mutation result is reset so the query cache does
 * not hold it either.
 */
export default function McpKeysPage() {
  const canManage = usePermission(PERMISSIONS.TENANCY_ROLES_MANAGE);
  const permissionsLoaded = useAuthStore((s) => s.permissionsLoaded);

  if (!permissionsLoaded && !canManage) {
    return (
      <p role="status" className="py-8 text-center text-gray-500 dark:text-gray-400">
        Provera ovlašćenja…
      </p>
    );
  }
  if (!canManage) {
    return (
      <div>
        <PageHeader title="MCP ključevi" />
        <p role="alert" className="admin-card p-6 text-sm text-gray-600 dark:text-gray-300">
          MCP ključeve može da vidi i pravi samo vlasnik restorana.
        </p>
      </div>
    );
  }
  return <McpKeysContent />;
}

function McpKeysContent() {
  const keys = useMcpKeys();
  const create = useCreateMcpKey();
  const revoke = useRevokeMcpKey();
  const { ask, dialog } = useConfirm();

  const [scope, setScope] = useState<McpKeyScope>('read');
  const [formError, setFormError] = useState<string | null>(null);
  const [created, setCreated] = useState<CreatedMcpKey | null>(null);
  const [copied, setCopied] = useState<'ok' | 'failed' | null>(null);
  const [rowError, setRowError] = useState<string | null>(null);
  const formRef = useRef<HTMLFormElement>(null);
  const keyRef = useRef<HTMLElement>(null);

  async function onCreate(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setFormError(null);
    const data = new FormData(event.currentTarget);
    const name = String(data.get('name') ?? '').trim();
    const days = parseExpiryDays(String(data.get('days') ?? ''));
    if (!name) {
      setFormError('Naziv je obavezan.');
      return;
    }
    if (days === null) {
      setFormError(`Rok mora biti ceo broj dana od 1 do ${EXPIRY_DAYS_MAX}.`);
      return;
    }
    try {
      const result = await create.mutateAsync({ name, scope, expiresInDays: days });
      setCreated(result);
      setCopied(null);
      // The secret now lives only in this component's state, not in the mutation cache.
      create.reset();
      formRef.current?.reset();
      setScope('read');
    } catch (err) {
      setFormError(
        isForbidden(err)
          ? 'Ključ može da napravi samo vlasnik restorana.'
          : err instanceof Error
            ? err.message
            : 'Pravljenje ključa nije uspelo.'
      );
    }
  }

  async function onCopy() {
    if (!created) return;
    if (await copyText(created.key)) {
      setCopied('ok');
    } else {
      // No clipboard (plain HTTP, denied): select the text so Ctrl+C finishes the job.
      selectElementText(keyRef.current);
      setCopied('failed');
    }
  }

  async function onRevoke(id: string, name: string) {
    const ok = await ask({
      title: 'Opozvati ključ?',
      message: `Ključ „${name}“ odmah prestaje da radi. MCP server koji ga koristi neće moći da se prijavi, a opoziv se ne može poništiti.`,
      confirmLabel: 'Opozovi ključ',
      danger: true,
    });
    if (!ok) return;
    setRowError(null);
    try {
      await revoke.mutateAsync(id);
      if (created?.id === id) setCreated(null);
    } catch (err) {
      setRowError(err instanceof Error ? err.message : 'Opoziv nije uspeo.');
    }
  }

  const list = keys.data ?? [];
  const now = new Date();

  return (
    <div>
      <PageHeader title="MCP ključevi" />
      <p className="mb-4 max-w-2xl text-sm text-gray-600 dark:text-gray-300">
        Ključ daje MCP serveru pristup podacima vašeg restorana. Važi do izabranog roka i može se
        opozvati u svakom trenutku.
      </p>

      {created && (
        <section
          aria-label="Novi ključ"
          className="mb-6 rounded border border-amber-400 bg-amber-50 p-4 text-sm dark:border-amber-600 dark:bg-amber-950"
        >
          <p role="alert" className="mb-2 font-semibold text-amber-800 dark:text-amber-200">
            Ključ se prikazuje samo jednom. Kopirajte ga sada, posle zatvaranja se ne može videti.
          </p>
          <code
            ref={keyRef}
            data-testid="mcp-new-key"
            className="block break-all rounded bg-white px-2 py-2 text-xs dark:bg-gray-900 dark:text-amber-100"
          >
            {created.key}
          </code>
          <div className="mt-3 flex flex-wrap items-center gap-3">
            <button type="button" onClick={() => void onCopy()} className="btn-primary press">
              Kopiraj ključ
            </button>
            <button
              type="button"
              onClick={() => {
                setCreated(null);
                setCopied(null);
              }}
              className="inline-flex min-h-11 items-center text-xs text-amber-800 underline dark:text-amber-300"
            >
              Sakrij ključ
            </button>
            {copied === 'ok' && (
              <span role="status" className="text-green-700 dark:text-green-300">
                Kopirano.
              </span>
            )}
            {copied === 'failed' && (
              <span role="status" className="text-red-700 dark:text-red-300">
                Kopiranje nije uspelo. Ključ je obeležen, pritisnite Ctrl+C.
              </span>
            )}
          </div>
          <p className="mt-3 text-gray-700 dark:text-gray-200">
            Ključ predajte administratoru sistema bezbednim putem (ne e-poštom i ne u četu); on ga
            upisuje na MCP server.
          </p>
        </section>
      )}

      <section className="admin-card mb-6 p-6" aria-label="Novi MCP ključ">
        <h2 className="mb-4 text-lg font-semibold text-gray-900 dark:text-white">Novi ključ</h2>
        <WriteLockNotice />
        <WriteLock>
          <form ref={formRef} onSubmit={onCreate} className="grid gap-4 md:max-w-xl">
            <div className="flex flex-col">
              <label htmlFor="mcp-name" className="mb-1 text-xs text-gray-500 dark:text-gray-400">
                Naziv
              </label>
              <input
                id="mcp-name"
                name="name"
                required
                maxLength={100}
                placeholder="npr. Asistent za meni"
                className="min-h-11 rounded border px-3 py-2 text-sm dark:border-gray-600 dark:bg-gray-900 dark:text-white"
              />
            </div>

            <fieldset className="grid gap-2">
              <legend className="mb-1 text-xs text-gray-500 dark:text-gray-400">Opseg</legend>
              {SCOPES.map((s) => (
                <label
                  key={s}
                  className="flex min-h-11 items-start gap-3 rounded border p-3 text-sm dark:border-gray-600"
                >
                  <input
                    type="radio"
                    name="scope"
                    value={s}
                    checked={scope === s}
                    onChange={() => setScope(s)}
                    className="mt-1"
                  />
                  <span>
                    <span className="block font-medium text-gray-900 dark:text-white">
                      {SCOPE_LABEL[s]}
                    </span>
                    <span className="block text-gray-600 dark:text-gray-300">{SCOPE_COPY[s]}</span>
                  </span>
                </label>
              ))}
              <p className="text-sm text-gray-600 dark:text-gray-300">{KEY_NEVER_COPY}</p>
            </fieldset>

            <div className="flex flex-col">
              <label htmlFor="mcp-days" className="mb-1 text-xs text-gray-500 dark:text-gray-400">
                Važi dana (1 do {EXPIRY_DAYS_MAX})
              </label>
              <input
                id="mcp-days"
                name="days"
                inputMode="numeric"
                defaultValue={String(EXPIRY_DAYS_DEFAULT)}
                className="min-h-11 w-32 rounded border px-3 py-2 text-sm dark:border-gray-600 dark:bg-gray-900 dark:text-white"
              />
            </div>

            {formError && (
              <p role="alert" className="text-sm text-red-600 dark:text-red-400">
                {formError}
              </p>
            )}
            <div>
              <button type="submit" disabled={create.isPending} className="btn-primary press">
                {create.isPending ? 'Pravljenje…' : 'Napravi ključ'}
              </button>
            </div>
          </form>
        </WriteLock>
      </section>

      <section className="admin-card p-6" aria-label="Postojeći ključevi">
        <h2 className="mb-4 text-lg font-semibold text-gray-900 dark:text-white">Ključevi</h2>
        {rowError && (
          <p role="alert" className="mb-3 text-sm text-red-600 dark:text-red-400">
            {rowError}
          </p>
        )}
        {keys.isLoading ? (
          <p role="status" className="py-4 text-sm text-gray-500 dark:text-gray-400">
            Učitavanje…
          </p>
        ) : keys.isError ? (
          <QueryErrorNotice error={keys.error} className="py-4 text-sm">
            <p role="alert" className="py-4 text-sm text-red-700 dark:text-red-400">
              {isForbidden(keys.error)
                ? 'Ključeve može da vidi samo vlasnik restorana.'
                : 'Nije moguće učitati ključeve.'}
            </p>
          </QueryErrorNotice>
        ) : list.length === 0 ? (
          <p className="text-sm text-gray-500 dark:text-gray-400">Još nema ključeva.</p>
        ) : (
          <div className="overflow-x-auto">
            <table className="min-w-full text-left text-sm" aria-label="MCP ključevi">
              <thead className="border-b border-gray-200 text-gray-500 dark:border-gray-700 dark:text-gray-400">
                <tr>
                  <th scope="col" className="px-3 py-2">
                    Naziv
                  </th>
                  <th scope="col" className="px-3 py-2">
                    Prefiks
                  </th>
                  <th scope="col" className="px-3 py-2">
                    Opseg
                  </th>
                  <th scope="col" className="px-3 py-2">
                    Važi do
                  </th>
                  <th scope="col" className="px-3 py-2">
                    Poslednja upotreba
                  </th>
                  <th scope="col" className="px-3 py-2">
                    Status
                  </th>
                  <th scope="col" className="px-3 py-2">
                    Akcije
                  </th>
                </tr>
              </thead>
              <tbody>
                {list.map((k) => {
                  const status = mcpKeyStatus(k, now);
                  return (
                    <tr key={k.id} className="border-b border-gray-100 dark:border-gray-700">
                      <td className="px-3 py-2">{k.name}</td>
                      <td className="px-3 py-2 font-mono text-xs">mk_{k.keyPrefix}…</td>
                      <td className="px-3 py-2">{SCOPE_LABEL[k.scope]}</td>
                      <td className="px-3 py-2">{formatKeyDate(k.expiresAt)}</td>
                      <td className="px-3 py-2">{formatKeyDate(k.lastUsedAt)}</td>
                      <td className="px-3 py-2">
                        <span
                          className={`rounded px-2 py-1 text-xs font-medium ${STATUS_STYLE[status]}`}
                        >
                          {STATUS_LABEL[status]}
                        </span>
                      </td>
                      <td className="px-3 py-2">
                        {status === 'active' && (
                          <WriteLock>
                            <button
                              type="button"
                              onClick={() => void onRevoke(k.id, k.name)}
                              disabled={revoke.isPending}
                              aria-label={`Opozovi ključ ${k.name}`}
                              className="inline-flex min-h-11 items-center text-xs text-red-600 hover:underline dark:text-red-400"
                            >
                              Opozovi
                            </button>
                          </WriteLock>
                        )}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </section>
      {dialog}
    </div>
  );
}
