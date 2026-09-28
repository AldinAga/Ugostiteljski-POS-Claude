'use client';

import { useEffect, useId, useRef, useState, type ReactNode } from 'react';
import {
  AlertTriangle,
  Check,
  Copy,
  ExternalLink,
  Loader2,
  Plus,
  RotateCcw,
  Sparkles,
  Trash2,
  X,
} from 'lucide-react';
import { DataErrorState, DataLoadingState } from '@/components/DataState';
import {
  useCreateDemoTenant,
  useDeleteDemoTenant,
  useDemoTenants,
  useResetDemoTenant,
} from '@/hooks/useApi';
import { classifyApiFailure } from '@/lib/api-error';
import { formatDateTime } from '@/lib/format';
import { adminWebUrl, posWebUrl } from '@/lib/env';
import { cn } from '@/lib/utils';
import type { DemoCredentials, DemoTenant } from '@/types';

type Dialog = { kind: 'reset' | 'delete'; tenant: DemoTenant } | null;

const BTN_SECONDARY =
  'press inline-flex min-h-11 items-center justify-center gap-2 rounded-lg border border-gray-300 bg-white/70 px-4 text-sm font-medium text-gray-700 hover-fine:bg-gray-50 focus:outline-none focus-visible:ring-2 focus-visible:ring-primary-400 disabled:opacity-50 dark:border-gray-600 dark:bg-gray-800/60 dark:text-gray-200';
const BTN_DANGER =
  'press inline-flex min-h-11 items-center justify-center gap-2 rounded-lg bg-red-600 px-4 text-sm font-medium text-white focus:outline-none focus-visible:ring-2 focus-visible:ring-red-400 disabled:cursor-not-allowed disabled:opacity-50';

/**
 * Serbian text for a failed create/reset/delete. Only a 4xx refusal carries a
 * message written for the operator (the 409 "Samo demo restoran…"); network
 * failures ("Failed to fetch"), auth and 5xx would otherwise leak raw English
 * or a bare "HTTP 500", so those go through classifyApiFailure.
 */
function actionErrorMessage(e: unknown): string {
  const failure = classifyApiFailure(e);
  const status = failure.status;
  const serverText = e instanceof Error ? e.message : '';
  if (
    status !== null &&
    status >= 400 &&
    status < 500 &&
    !failure.requiresLogin &&
    serverText &&
    !/^HTTP \d+$/.test(serverText)
  ) {
    return serverText;
  }
  switch (failure.kind) {
    case 'auth':
      return `${failure.title}. Prijavite se ponovo i pokušajte još jednom.`;
    case 'network':
      return 'Server nije dostupan — akcija nije izvršena. Proverite vezu i pokušajte ponovo.';
    case 'unimplemented':
      return 'Server ne podržava ovu akciju (HTTP 404) — akcija nije izvršena.';
    default:
      return `Greška na serveru${status ? ` (HTTP ${status})` : ''} — akcija nije izvršena. Pokušajte ponovo.`;
  }
}

function credentialsText(c: DemoCredentials): string {
  return [
    `Restoran: ${c.name}`,
    `ID klijenta: ${c.tenantId}`,
    `Administracija (${adminWebUrl()}/login): ${c.ownerEmail} / ${c.password}`,
    `POS (${posWebUrl()}):`,
    ...c.employees.map((e) => `  ${e.role} ${e.name} — šifra ${e.code}, PIN ${e.pin}`),
  ].join('\n');
}

/**
 * Credentials live only in this component's parent state: never in the query
 * cache, storage or logs. Closing the panel drops them for good — the server
 * keeps only hashes, so a reset is the only way to get a working login again.
 */
function CredentialsPanel({ creds, onClose }: { creds: DemoCredentials; onClose: () => void }) {
  const [copy, setCopy] = useState<'idle' | 'done' | 'failed'>('idle');
  const headingRef = useRef<HTMLHeadingElement>(null);

  useEffect(() => headingRef.current?.focus(), []);

  async function copyAll() {
    try {
      if (!navigator.clipboard) throw new Error('no clipboard');
      await navigator.clipboard.writeText(credentialsText(creds));
      setCopy('done');
    } catch {
      setCopy('failed');
    }
  }

  return (
    <section
      className="admin-card page-enter space-y-4 border-amber-300/70 p-5 dark:border-amber-500/30"
      aria-labelledby="demo-creds-title"
    >
      <div className="flex items-start justify-between gap-4">
        <h2
          id="demo-creds-title"
          ref={headingRef}
          tabIndex={-1}
          className="text-lg font-semibold text-gray-900 focus:outline-none dark:text-gray-100"
        >
          Pristupni podaci — {creds.name}
        </h2>
        <button
          type="button"
          className="press -m-2 inline-flex h-11 w-11 shrink-0 items-center justify-center rounded-lg text-gray-500 hover-fine:bg-gray-100 focus:outline-none focus-visible:ring-2 focus-visible:ring-primary-400 dark:text-gray-400 dark:hover-fine:bg-gray-700"
          aria-label="Zatvori pristupne podatke"
          onClick={onClose}
        >
          <X className="h-5 w-5" aria-hidden />
        </button>
      </div>

      <div className="flex gap-3 rounded-lg bg-amber-50 p-3 text-sm text-amber-900 dark:bg-amber-500/10 dark:text-amber-200">
        <AlertTriangle className="mt-0.5 h-5 w-5 shrink-0" aria-hidden />
        <p>
          Ovi podaci se prikazuju samo sada i neće biti ponovo prikazani. Kopirajte ih pre
          zatvaranja — novi se mogu dobiti samo resetovanjem restorana.
        </p>
      </div>

      <dl className="grid grid-cols-[auto_1fr] gap-x-6 gap-y-2 text-sm">
        <dt className="text-gray-500 dark:text-gray-400">ID klijenta</dt>
        <dd className="break-all font-mono text-gray-900 dark:text-gray-100">{creds.tenantId}</dd>
        <dt className="text-gray-500 dark:text-gray-400">Admin e-pošta</dt>
        <dd className="break-all font-mono text-gray-900 dark:text-gray-100">{creds.ownerEmail}</dd>
        <dt className="text-gray-500 dark:text-gray-400">Lozinka</dt>
        <dd className="break-all font-mono text-gray-900 dark:text-gray-100">{creds.password}</dd>
      </dl>

      <div className="overflow-x-auto rounded-lg border border-gray-200 dark:border-gray-700">
        <table className="w-full text-sm">
          <thead>
            <tr className="bg-gray-50 text-left text-gray-500 dark:bg-gray-700/50 dark:text-gray-400">
              <th className="px-3 py-2 font-medium">Zaposleni</th>
              <th className="px-3 py-2 font-medium">Uloga</th>
              <th className="px-3 py-2 font-medium">Šifra</th>
              <th className="px-3 py-2 font-medium">PIN</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-gray-200 text-gray-900 dark:divide-gray-700 dark:text-gray-100">
            {creds.employees.map((e) => (
              <tr key={e.code}>
                <td className="px-3 py-2">{e.name}</td>
                <td className="px-3 py-2">{e.role}</td>
                <td className="px-3 py-2 font-mono">{e.code}</td>
                <td className="px-3 py-2 font-mono tabular-nums">{e.pin}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>

      <div className="flex flex-wrap items-center gap-3">
        <button
          type="button"
          className="btn-primary press inline-flex min-h-11 items-center gap-2"
          onClick={copyAll}
        >
          {copy === 'done' ? (
            <Check className="h-4 w-4" aria-hidden />
          ) : (
            <Copy className="h-4 w-4" aria-hidden />
          )}
          Kopiraj pristupne podatke
        </button>
        <span role="status" className="text-sm">
          {copy === 'done' && (
            <span className="text-emerald-700 dark:text-emerald-400">Kopirano</span>
          )}
          {copy === 'failed' && (
            <span className="text-red-700 dark:text-red-300">
              Kopiranje nije uspelo — označite i kopirajte podatke ručno.
            </span>
          )}
        </span>
      </div>
    </section>
  );
}

/**
 * Minimal accessible modal: focus moves in on open, Tab stays inside, Escape
 * closes (unless an action is running), focus returns to the opener on close.
 */
function Modal({
  title,
  onClose,
  locked,
  children,
}: {
  title: string;
  onClose: () => void;
  locked: boolean;
  children: ReactNode;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const titleId = useId();

  useEffect(() => {
    const opener = document.activeElement as HTMLElement | null;
    const first = ref.current?.querySelector<HTMLElement>('input, button:not([disabled])');
    first?.focus();
    return () => opener?.focus?.();
  }, []);

  function onKeyDown(e: React.KeyboardEvent) {
    if (e.key === 'Escape' && !locked) {
      e.stopPropagation();
      onClose();
      return;
    }
    if (e.key !== 'Tab' || !ref.current) return;
    const items = Array.from(
      ref.current.querySelectorAll<HTMLElement>('input, button:not([disabled]), a[href]')
    );
    if (items.length === 0) return;
    const first = items[0];
    const last = items[items.length - 1];
    if (e.shiftKey && document.activeElement === first) {
      e.preventDefault();
      last.focus();
    } else if (!e.shiftKey && document.activeElement === last) {
      e.preventDefault();
      first.focus();
    }
  }

  return (
    <div
      className="fixed inset-0 z-50 grid place-items-center bg-gray-950/50 p-4 backdrop-blur-sm"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget && !locked) onClose();
      }}
    >
      <div
        ref={ref}
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        onKeyDown={onKeyDown}
        className="admin-card page-enter w-full max-w-md space-y-4 p-6"
      >
        <h2 id={titleId} className="text-lg font-semibold text-gray-900 dark:text-gray-100">
          {title}
        </h2>
        {children}
      </div>
    </div>
  );
}

export default function DemoTenantsPage() {
  const { data, isLoading, isError, error, refetch } = useDemoTenants();
  const create = useCreateDemoTenant();
  const reset = useResetDemoTenant();
  const remove = useDeleteDemoTenant();
  const [creds, setCreds] = useState<DemoCredentials | null>(null);
  const [dialog, setDialog] = useState<Dialog>(null);
  const [typedName, setTypedName] = useState('');
  const [actionError, setActionError] = useState<string | null>(null);
  const busy = create.isPending || reset.isPending || remove.isPending;
  const rows = data ?? [];

  function closeDialog() {
    setDialog(null);
    setTypedName('');
  }

  async function run<T>(fn: () => Promise<T>, onDone: (r: T) => void) {
    setActionError(null);
    try {
      onDone(await fn());
    } catch (e) {
      setActionError(actionErrorMessage(e));
    } finally {
      // Detach the observers so gcTime 0 can drop the credential payload immediately;
      // the only copy left is the panel's state.
      create.reset();
      reset.reset();
      remove.reset();
      closeDialog();
    }
  }

  return (
    <div className="space-y-6">
      <div className="flex flex-col gap-4 sm:flex-row sm:items-center sm:justify-between">
        <div>
          <h1 className="admin-heading text-2xl font-bold">Demo restorani</h1>
          <p className="mt-1 max-w-2xl text-gray-500 dark:text-gray-400">
            Izolovani restorani sa realističnim podacima za prezentacije. Pravi klijenti se ovde ne
            mogu resetovati ni obrisati.
          </p>
        </div>
        <button
          type="button"
          className="btn-primary press inline-flex min-h-11 shrink-0 items-center justify-center gap-2"
          disabled={busy}
          onClick={() => run(() => create.mutateAsync(undefined), setCreds)}
        >
          {create.isPending ? (
            <Loader2 className="h-4 w-4 animate-spin motion-reduce:animate-none" aria-hidden />
          ) : (
            <Plus className="h-4 w-4" aria-hidden />
          )}
          {create.isPending ? 'Pravim demo…' : 'Napravi demo restoran'}
        </button>
      </div>

      {actionError && (
        <div
          role="alert"
          className="admin-card flex items-start gap-3 border-red-300/70 p-4 text-sm text-red-800 dark:border-red-500/30 dark:text-red-200"
        >
          <AlertTriangle className="mt-0.5 h-5 w-5 shrink-0" aria-hidden />
          <p className="flex-1">{actionError}</p>
          <button
            type="button"
            className="press -m-2 inline-flex h-11 w-11 items-center justify-center rounded-lg focus:outline-none focus-visible:ring-2 focus-visible:ring-red-400"
            aria-label="Zatvori poruku"
            onClick={() => setActionError(null)}
          >
            <X className="h-4 w-4" aria-hidden />
          </button>
        </div>
      )}

      {creds && <CredentialsPanel creds={creds} onClose={() => setCreds(null)} />}

      {isLoading ? (
        <DataLoadingState />
      ) : isError ? (
        <DataErrorState error={error} onRetry={() => refetch()} testId="demo-tenants-error" />
      ) : rows.length === 0 ? (
        <div className="admin-card flex flex-col items-center gap-3 px-6 py-14 text-center">
          <span className="icon-chip h-12 w-12">
            <Sparkles className="h-6 w-6" aria-hidden />
          </span>
          <h2 className="text-lg font-semibold text-gray-900 dark:text-gray-100">
            Još nema demo restorana
          </h2>
          <p className="max-w-md text-sm text-gray-500 dark:text-gray-400">
            Napravite jedan za prezentaciju — dobija meni, stolove, zaposlene i istoriju prometa za
            nekoliko sekundi.
          </p>
        </div>
      ) : (
        <div className="admin-card overflow-x-auto">
          <table className="w-full">
            <thead>
              <tr className="bg-gray-50 text-left text-sm text-gray-500 dark:bg-gray-700/50 dark:text-gray-400">
                <th className="p-4 font-medium">Naziv</th>
                <th className="p-4 font-medium">Poslednji reset</th>
                <th className="p-4 font-medium">Prijava</th>
                <th className="p-4 text-right font-medium">Akcije</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-gray-200 dark:divide-gray-700">
              {rows.map((t) => {
                const resetting = reset.isPending && reset.variables === t.id;
                return (
                  <tr key={t.id} className="text-gray-900 dark:text-gray-100">
                    <td className="p-4">
                      <div className="font-medium">{t.name}</div>
                      <div className="font-mono text-xs text-gray-500 dark:text-gray-400">
                        {t.slug}
                      </div>
                    </td>
                    <td className="p-4 text-sm tabular-nums">
                      {t.demoSeededAt ? formatDateTime(t.demoSeededAt) : '—'}
                    </td>
                    <td className="p-4 text-sm">
                      <div className="flex flex-wrap gap-1">
                        <a
                          className="inline-flex min-h-11 items-center gap-1 rounded-lg px-2 text-primary-700 underline-offset-4 hover-fine:underline focus:outline-none focus-visible:ring-2 focus-visible:ring-primary-400 dark:text-primary-300"
                          href={posWebUrl()}
                          target="_blank"
                          rel="noreferrer"
                        >
                          POS <ExternalLink className="h-3.5 w-3.5" aria-hidden />
                        </a>
                        <a
                          className="inline-flex min-h-11 items-center gap-1 rounded-lg px-2 text-primary-700 underline-offset-4 hover-fine:underline focus:outline-none focus-visible:ring-2 focus-visible:ring-primary-400 dark:text-primary-300"
                          href={`${adminWebUrl()}/login`}
                          target="_blank"
                          rel="noreferrer"
                        >
                          Administracija <ExternalLink className="h-3.5 w-3.5" aria-hidden />
                        </a>
                      </div>
                    </td>
                    <td className="p-4">
                      <div className="flex justify-end gap-2">
                        <button
                          type="button"
                          className={BTN_SECONDARY}
                          disabled={busy}
                          aria-label={`Resetuj ${t.name}`}
                          onClick={() => setDialog({ kind: 'reset', tenant: t })}
                        >
                          {resetting ? (
                            <Loader2
                              className="h-4 w-4 animate-spin motion-reduce:animate-none"
                              aria-hidden
                            />
                          ) : (
                            <RotateCcw className="h-4 w-4" aria-hidden />
                          )}
                          {resetting ? 'Resetujem…' : 'Resetuj'}
                        </button>
                        <button
                          type="button"
                          className={cn(BTN_SECONDARY, 'text-red-700 dark:text-red-300')}
                          disabled={busy}
                          aria-label={`Obriši ${t.name}`}
                          onClick={() => setDialog({ kind: 'delete', tenant: t })}
                        >
                          <Trash2 className="h-4 w-4" aria-hidden />
                          Obriši
                        </button>
                      </div>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
          <p className="px-4 py-3 text-xs text-gray-500 dark:text-gray-400">
            Poslednji reset — vreme kada su demo podaci poslednji put generisani.
          </p>
        </div>
      )}

      {dialog?.kind === 'reset' && (
        <Modal title={`Resetovati „${dialog.tenant.name}“?`} onClose={closeDialog} locked={busy}>
          <p className="text-sm text-gray-600 dark:text-gray-300">
            Sve porudžbine, izveštaji i zalihe biće zamenjeni svežim demo podacima. Lozinka i
            PIN-ovi se menjaju — stari prestaju da važe. Upareni uređaji ostaju.
          </p>
          {reset.isPending && (
            <p
              role="status"
              className="flex items-center gap-2 text-sm text-gray-600 dark:text-gray-300"
            >
              <Loader2 className="h-4 w-4 animate-spin motion-reduce:animate-none" aria-hidden />
              Generišem demo podatke, ovo može potrajati nekoliko sekundi…
            </p>
          )}
          <div className="flex justify-end gap-2">
            <button type="button" className={BTN_SECONDARY} disabled={busy} onClick={closeDialog}>
              Otkaži
            </button>
            <button
              type="button"
              className="btn-primary press inline-flex min-h-11 items-center gap-2"
              disabled={busy}
              onClick={() => run(() => reset.mutateAsync(dialog.tenant.id), setCreds)}
            >
              {reset.isPending ? 'Resetujem…' : 'Da, resetuj'}
            </button>
          </div>
        </Modal>
      )}

      {dialog?.kind === 'delete' && (
        <Modal
          title={`Trajno obrisati „${dialog.tenant.name}“?`}
          onClose={closeDialog}
          locked={busy}
        >
          <p className="text-sm text-gray-600 dark:text-gray-300">
            Restoran i svi njegovi podaci biće nepovratno obrisani. Za potvrdu upišite tačan naziv:{' '}
            <span className="font-semibold text-gray-900 dark:text-gray-100">
              {dialog.tenant.name}
            </span>
          </p>
          <label className="block text-sm font-medium text-gray-700 dark:text-gray-200">
            Upišite naziv restorana
            <input
              className="mt-1 min-h-11 w-full rounded-lg border border-gray-300 bg-white px-3 text-gray-900 focus:outline-none focus-visible:ring-2 focus-visible:ring-red-400 dark:border-gray-600 dark:bg-gray-900 dark:text-gray-100"
              value={typedName}
              autoComplete="off"
              spellCheck={false}
              onChange={(e) => setTypedName(e.target.value)}
            />
          </label>
          <div className="flex justify-end gap-2">
            <button type="button" className={BTN_SECONDARY} disabled={busy} onClick={closeDialog}>
              Otkaži
            </button>
            <button
              type="button"
              className={BTN_DANGER}
              disabled={busy || typedName !== dialog.tenant.name}
              onClick={() => {
                const id = dialog.tenant.id;
                run(
                  () => remove.mutateAsync(id),
                  () => setCreds((c) => (c?.tenantId === id ? null : c))
                );
              }}
            >
              {remove.isPending && (
                <Loader2 className="h-4 w-4 animate-spin motion-reduce:animate-none" aria-hidden />
              )}
              Trajno obriši
            </button>
          </div>
        </Modal>
      )}
    </div>
  );
}
