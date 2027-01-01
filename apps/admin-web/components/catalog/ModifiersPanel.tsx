'use client';

import { FormEvent, useState } from 'react';
import { QueryErrorNotice } from '@/components/QueryErrorNotice';
import { EyeOff, Eye, Pencil, Plus, Trash2 } from 'lucide-react';
import {
  useAddModifier,
  useCreateModifierGroup,
  useDeleteModifier,
  useDeleteModifierGroup,
  useModifierGroups,
  useUpdateModifier,
  useUpdateModifierGroup,
} from '@/hooks/useModifiers';
import { usePermission } from '@/components/PermissionGate';
import { PERMISSIONS } from '@/lib/permissions';
import { useConfirm } from '@/components/ConfirmDialog';
import { WriteLock, WriteLockNotice } from '@/components/licence/WriteLock';
import { formatMinorAmount } from '@/lib/money';
import {
  groupRule,
  minorToInput,
  modifierErrorMessage,
  parseGroupForm,
  parsePriceDeltaMinor,
} from '@/lib/modifiers';
import type { Modifier, ModifierGroup } from '@/types/modifiers';

const focusRing =
  'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary-500 focus-visible:ring-offset-1 dark:focus-visible:ring-primary-300 dark:focus-visible:ring-offset-gray-900';
const inputClass =
  'min-h-10 rounded-lg border px-3 py-2 text-sm dark:border-slate-600 dark:bg-slate-900 dark:text-white';
const iconBtn = `flex h-10 w-10 items-center justify-center rounded-lg text-gray-600 hover:bg-gray-100 dark:text-gray-300 dark:hover:bg-gray-700 ${focusRing}`;
const ghostBtn = `min-h-10 rounded-lg border px-4 py-2 text-sm dark:border-gray-600 dark:text-gray-200 ${focusRing}`;

function Badge({
  children,
  tone = 'gray',
}: {
  children: React.ReactNode;
  tone?: 'gray' | 'amber';
}) {
  const color =
    tone === 'amber'
      ? 'bg-amber-100 text-amber-800 dark:bg-amber-900/40 dark:text-amber-200'
      : 'bg-gray-100 text-gray-700 dark:bg-gray-700 dark:text-gray-200';
  return (
    <span className={`rounded-full px-2 py-0.5 text-xs font-medium ${color}`}>{children}</span>
  );
}

// ---------------------------------------------------------------------------

function GroupForm({
  group,
  onCancel,
  onSubmit,
  saving,
  error,
}: {
  group: ModifierGroup | null;
  onCancel: () => void;
  onSubmit: (v: NonNullable<ReturnType<typeof okValue>>) => void;
  saving: boolean;
  error: string | null;
}) {
  const [localError, setLocalError] = useState<string | null>(null);
  const [unlimited, setUnlimited] = useState(group ? group.maxSelect === null : false);
  const id = group?.id ?? 'new';

  function submit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const f = new FormData(e.currentTarget);
    const parsed = parseGroupForm({
      code: String(f.get('code') ?? ''),
      name: String(f.get('name') ?? ''),
      minSelect: String(f.get('minSelect') ?? ''),
      maxSelect: String(f.get('maxSelect') ?? ''),
      maxUnlimited: unlimited,
      isRequired: f.get('isRequired') === 'on',
    });
    if (!parsed.ok) {
      setLocalError(parsed.error);
      return;
    }
    setLocalError(null);
    onSubmit(parsed.value);
  }

  const shown = localError ?? error;
  return (
    <form
      onSubmit={submit}
      aria-label={group ? `Izmena grupe ${group.name}` : 'Nova grupa modifikatora'}
      className="grid gap-3 rounded-xl border bg-white/70 p-4 dark:border-gray-700 dark:bg-gray-800/60 sm:grid-cols-2"
    >
      <WriteLock>
        <div className="flex flex-col">
          <label
            htmlFor={`mg-name-${id}`}
            className="mb-1 text-xs text-gray-600 dark:text-gray-400"
          >
            Naziv grupe
          </label>
          <input
            id={`mg-name-${id}`}
            name="name"
            required
            defaultValue={group?.name ?? ''}
            placeholder="npr. Pečenost"
            className={inputClass}
          />
        </div>
        <div className="flex flex-col">
          <label
            htmlFor={`mg-code-${id}`}
            className="mb-1 text-xs text-gray-600 dark:text-gray-400"
          >
            Šifra (jedinstvena)
          </label>
          <input
            id={`mg-code-${id}`}
            name="code"
            required
            defaultValue={group?.code ?? ''}
            placeholder="npr. pecenost"
            className={inputClass}
          />
        </div>
        <div className="flex flex-col">
          <label htmlFor={`mg-min-${id}`} className="mb-1 text-xs text-gray-600 dark:text-gray-400">
            Najmanje izbora
          </label>
          <input
            id={`mg-min-${id}`}
            name="minSelect"
            type="number"
            min="0"
            step="1"
            defaultValue={group?.minSelect ?? 0}
            className={inputClass}
          />
        </div>
        <div className="flex flex-col">
          <label htmlFor={`mg-max-${id}`} className="mb-1 text-xs text-gray-600 dark:text-gray-400">
            Najviše izbora
          </label>
          <input
            id={`mg-max-${id}`}
            name="maxSelect"
            type="number"
            min="0"
            step="1"
            required={!unlimited}
            disabled={unlimited}
            defaultValue={group?.maxSelect ?? 1}
            className={inputClass}
          />
          <label className="mt-2 flex min-h-10 items-center gap-2 text-sm text-gray-800 dark:text-gray-200">
            <input
              name="maxUnlimited"
              type="checkbox"
              checked={unlimited}
              onChange={(e) => setUnlimited(e.target.checked)}
            />
            Neograničeno
          </label>
        </div>
        <label className="flex min-h-10 items-center gap-2 text-sm text-gray-800 dark:text-gray-200 sm:col-span-2">
          <input
            name="isRequired"
            type="checkbox"
            defaultChecked={group?.isRequired ?? false}
            className="h-5 w-5"
          />
          Obavezan izbor (konobar mora izabrati pre slanja u kuhinju)
        </label>
      </WriteLock>
      {shown && (
        <p role="alert" className="text-sm text-red-600 dark:text-red-400 sm:col-span-2">
          {shown}
        </p>
      )}
      <div className="flex justify-end gap-2 sm:col-span-2">
        <button type="button" onClick={onCancel} disabled={saving} className={ghostBtn}>
          Otkaži
        </button>
        <WriteLock>
          <button type="submit" disabled={saving} className="btn-primary press">
            {saving ? 'Čuvanje…' : 'Sačuvaj grupu'}
          </button>
        </WriteLock>
      </div>
    </form>
  );
}
// Samo za tip parametra onSubmit.
const okValue = (p: ReturnType<typeof parseGroupForm>) => (p.ok ? p.value : null);

// ---------------------------------------------------------------------------

function ModifierForm({
  modifier,
  onCancel,
  onSubmit,
  saving,
  error,
}: {
  modifier: Modifier | null;
  onCancel: () => void;
  onSubmit: (v: { name: string; priceDeltaMinor: number; isDefault: boolean }) => void;
  saving: boolean;
  error: string | null;
}) {
  const [localError, setLocalError] = useState<string | null>(null);
  const id = modifier?.id ?? 'new';

  function submit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const f = new FormData(e.currentTarget);
    const name = String(f.get('name') ?? '').trim();
    const price = parsePriceDeltaMinor(String(f.get('price') ?? ''));
    if (!name) return setLocalError('Naziv opcije je obavezan.');
    if (price === null) return setLocalError('Doplata mora biti iznos, npr. 1,50 ili -0,50.');
    setLocalError(null);
    onSubmit({ name, priceDeltaMinor: price, isDefault: f.get('isDefault') === 'on' });
  }

  const shown = localError ?? error;
  return (
    <form
      onSubmit={submit}
      aria-label={modifier ? `Izmena opcije ${modifier.name}` : 'Nova opcija'}
      className="flex flex-wrap items-end gap-3 rounded-lg bg-gray-50 p-3 dark:bg-gray-900/50"
    >
      <WriteLock>
        <div className="flex min-w-40 flex-1 flex-col">
          <label
            htmlFor={`mo-name-${id}`}
            className="mb-1 text-xs text-gray-600 dark:text-gray-400"
          >
            Naziv opcije
          </label>
          <input
            id={`mo-name-${id}`}
            name="name"
            required
            defaultValue={modifier?.name ?? ''}
            className={inputClass}
          />
        </div>
        <div className="flex w-32 flex-col">
          <label
            htmlFor={`mo-price-${id}`}
            className="mb-1 text-xs text-gray-600 dark:text-gray-400"
          >
            Doplata
          </label>
          <input
            id={`mo-price-${id}`}
            name="price"
            inputMode="decimal"
            defaultValue={modifier ? minorToInput(modifier.priceDeltaMinor) : ''}
            placeholder="0,00"
            className={inputClass}
          />
        </div>
        <label className="flex min-h-10 items-center gap-2 text-sm text-gray-800 dark:text-gray-200">
          <input
            name="isDefault"
            type="checkbox"
            defaultChecked={modifier?.isDefault ?? false}
            className="h-5 w-5"
          />
          Podrazumevano
        </label>
      </WriteLock>
      <div className="flex gap-2">
        <button type="button" onClick={onCancel} disabled={saving} className={ghostBtn}>
          Otkaži
        </button>
        <WriteLock>
          <button type="submit" disabled={saving} className="btn-primary press">
            {saving ? 'Čuvanje…' : 'Sačuvaj'}
          </button>
        </WriteLock>
      </div>
      {shown && (
        <p role="alert" className="w-full text-sm text-red-600 dark:text-red-400">
          {shown}
        </p>
      )}
    </form>
  );
}

// ---------------------------------------------------------------------------

function ModifierRow({
  modifier,
  canManage,
  onError,
}: {
  modifier: Modifier;
  canManage: boolean;
  onError: (m: string | null) => void;
}) {
  const update = useUpdateModifier();
  const remove = useDeleteModifier();
  const { ask, dialog } = useConfirm();
  const [editing, setEditing] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);

  if (editing) {
    return (
      <li>
        <ModifierForm
          modifier={modifier}
          saving={update.isPending}
          error={formError}
          onCancel={() => setEditing(false)}
          onSubmit={async (v) => {
            setFormError(null);
            try {
              await update.mutateAsync({ id: modifier.id, data: v });
              setEditing(false);
            } catch (err) {
              setFormError(modifierErrorMessage(err, 'Čuvanje nije uspelo.'));
            }
          }}
        />
      </li>
    );
  }

  async function toggleActive() {
    onError(null);
    try {
      await update.mutateAsync({ id: modifier.id, data: { isActive: !modifier.isActive } });
    } catch (err) {
      onError(modifierErrorMessage(err));
    }
  }

  async function hardDelete() {
    const ok = await ask({
      title: 'Trajno obrisati opciju?',
      message: `Opcija "${modifier.name}" se briše i to se ne može poništiti. Stare narudžbine zadržavaju svoj zapis. Ako je samo uklanjate iz ponude, koristite "Sakrij".`,
      confirmLabel: 'Trajno obriši',
      danger: true,
    });
    if (!ok) return;
    onError(null);
    try {
      await remove.mutateAsync(modifier.id);
    } catch (err) {
      onError(modifierErrorMessage(err, 'Brisanje nije uspelo.'));
    }
  }

  return (
    <li className="flex flex-wrap items-center gap-2 py-1.5">
      <span className="min-w-32 flex-1 text-sm text-gray-900 dark:text-white">{modifier.name}</span>
      <span className="text-sm tabular-nums text-gray-700 dark:text-gray-300">
        {modifier.priceDeltaMinor > 0 ? '+' : ''}
        {formatMinorAmount(modifier.priceDeltaMinor)}
      </span>
      {modifier.isDefault && <Badge>Podrazumevano</Badge>}
      {!modifier.isActive && <Badge tone="amber">Sakriveno</Badge>}
      <span role="status" className="sr-only">
        {modifier.isActive ? '' : `Opcija ${modifier.name} je sakrivena.`}
      </span>
      {canManage && (
        <WriteLock>
          <div className="flex">
            <button
              type="button"
              aria-label={`Uredi opciju ${modifier.name}`}
              onClick={() => setEditing(true)}
              className={iconBtn}
            >
              <Pencil className="h-4 w-4" aria-hidden="true" />
            </button>
            <button
              type="button"
              aria-label={`${modifier.isActive ? 'Sakrij' : 'Prikaži'} opciju ${modifier.name}`}
              title={modifier.isActive ? 'Sakrij (može se vratiti)' : 'Prikaži ponovo'}
              onClick={toggleActive}
              className={iconBtn}
            >
              {modifier.isActive ? (
                <EyeOff className="h-4 w-4" aria-hidden="true" />
              ) : (
                <Eye className="h-4 w-4" aria-hidden="true" />
              )}
            </button>
            <button
              type="button"
              aria-label={`Trajno obriši opciju ${modifier.name}`}
              title="Trajno obriši"
              onClick={hardDelete}
              className={`${iconBtn} !text-red-600 dark:!text-red-400`}
            >
              <Trash2 className="h-4 w-4" aria-hidden="true" />
            </button>
          </div>
        </WriteLock>
      )}
      {dialog}
    </li>
  );
}

// ---------------------------------------------------------------------------

function GroupCard({ group, canManage }: { group: ModifierGroup; canManage: boolean }) {
  const { ask, dialog } = useConfirm();
  const update = useUpdateModifierGroup();
  const remove = useDeleteModifierGroup();
  const addModifier = useAddModifier();
  const [editing, setEditing] = useState(false);
  const [adding, setAdding] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);
  const [rowError, setRowError] = useState<string | null>(null);

  async function toggleActive() {
    setRowError(null);
    try {
      await update.mutateAsync({ id: group.id, data: { isActive: !group.isActive } });
    } catch (err) {
      setRowError(modifierErrorMessage(err));
    }
  }

  async function hardDelete() {
    const ok = await ask({
      title: 'Trajno obrisati grupu?',
      message: `Grupa "${group.name}" se briše sa svim opcijama i to se ne može poništiti. Stare narudžbine zadržavaju svoj zapis. Ako je samo uklanjate iz ponude, koristite "Sakrij".`,
      confirmLabel: 'Trajno obriši',
      danger: true,
    });
    if (!ok) return;
    setRowError(null);
    try {
      await remove.mutateAsync(group.id);
    } catch (err) {
      setRowError(modifierErrorMessage(err, 'Brisanje nije uspelo.'));
    }
  }

  return (
    <article aria-label={`Grupa ${group.name}`} className="admin-card p-4">
      {editing ? (
        <GroupForm
          group={group}
          saving={update.isPending}
          error={formError}
          onCancel={() => setEditing(false)}
          onSubmit={async (v) => {
            setFormError(null);
            try {
              await update.mutateAsync({ id: group.id, data: v });
              setEditing(false);
            } catch (err) {
              setFormError(modifierErrorMessage(err, 'Čuvanje nije uspelo.'));
            }
          }}
        />
      ) : (
        <div className="flex flex-wrap items-center gap-2">
          <h3 className="text-base font-semibold text-gray-900 dark:text-white">{group.name}</h3>
          <code className="text-xs text-gray-500 dark:text-gray-400">{group.code}</code>
          <Badge>Izbora: {groupRule(group)}</Badge>
          {group.isRequired && <Badge>Obavezno</Badge>}
          {!group.isActive && <Badge tone="amber">Sakrivena</Badge>}
          <span role="status" className="sr-only">
            {group.isActive ? '' : `Grupa ${group.name} je sakrivena.`}
          </span>
          {canManage && (
            <WriteLock>
              <div className="ml-auto flex flex-wrap gap-1">
                <button
                  type="button"
                  aria-label={`Uredi grupu ${group.name}`}
                  onClick={() => setEditing(true)}
                  className={iconBtn}
                >
                  <Pencil className="h-4 w-4" aria-hidden="true" />
                </button>
                <button
                  type="button"
                  onClick={toggleActive}
                  disabled={update.isPending}
                  className={`${ghostBtn} flex items-center gap-1.5`}
                >
                  {group.isActive ? (
                    <EyeOff className="h-4 w-4" aria-hidden="true" />
                  ) : (
                    <Eye className="h-4 w-4" aria-hidden="true" />
                  )}
                  <span>
                    {group.isActive ? 'Sakrij' : 'Prikaži'}
                    <span className="sr-only"> grupu {group.name}</span>
                  </span>
                </button>
                <button
                  type="button"
                  onClick={hardDelete}
                  disabled={remove.isPending}
                  className={`${ghostBtn} flex items-center gap-1.5 !text-red-600 dark:!text-red-400`}
                >
                  <Trash2 className="h-4 w-4" aria-hidden="true" />
                  <span>
                    Trajno obriši<span className="sr-only"> grupu {group.name}</span>
                  </span>
                </button>
              </div>
            </WriteLock>
          )}
        </div>
      )}

      {rowError && (
        <p role="alert" className="mt-2 text-sm text-red-600 dark:text-red-400">
          {rowError}
        </p>
      )}

      <ul className="mt-3 divide-y divide-gray-100 dark:divide-gray-700" aria-label="Opcije">
        {group.modifiers.map((m) => (
          <ModifierRow key={m.id} modifier={m} canManage={canManage} onError={setRowError} />
        ))}
        {group.modifiers.length === 0 && (
          <li className="py-2 text-sm text-gray-500 dark:text-gray-400">Još nema opcija.</li>
        )}
      </ul>

      {canManage &&
        (adding ? (
          <div className="mt-2">
            <ModifierForm
              modifier={null}
              saving={addModifier.isPending}
              error={formError}
              onCancel={() => setAdding(false)}
              onSubmit={async (v) => {
                setFormError(null);
                try {
                  await addModifier.mutateAsync({ groupId: group.id, data: v });
                  setAdding(false);
                } catch (err) {
                  setFormError(modifierErrorMessage(err, 'Dodavanje nije uspelo.'));
                }
              }}
            />
          </div>
        ) : (
          <WriteLock>
            <button
              type="button"
              onClick={() => {
                setFormError(null);
                setAdding(true);
              }}
              className={`${ghostBtn} mt-2 flex items-center gap-1.5`}
            >
              <Plus className="h-4 w-4" aria-hidden="true" />
              Nova opcija
              <span className="sr-only"> u grupi {group.name}</span>
            </button>
          </WriteLock>
        ))}
      {dialog}
    </article>
  );
}

// ---------------------------------------------------------------------------

export function ModifiersPanel() {
  const canManage = usePermission(PERMISSIONS.CATALOG_MANAGE);
  const query = useModifierGroups();
  const create = useCreateModifierGroup();
  const [creating, setCreating] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);
  const groups = query.data ?? [];

  return (
    <section className="mt-8" aria-label="Modifikatori">
      <div className="mb-3 flex flex-wrap items-center justify-between gap-3">
        <div>
          <h2 className="text-lg font-semibold text-gray-900 dark:text-white">Modifikatori</h2>
          <p className="text-sm text-gray-600 dark:text-gray-400">
            Grupe opcija jela, na primer „Pečenost: srednje, dobro“ ili „Dodaci“. Grupe se dodeljuju
            jelu u formi proizvoda.
          </p>
        </div>
        {canManage && !creating && (
          <WriteLock>
            <button
              type="button"
              onClick={() => {
                setFormError(null);
                setCreating(true);
              }}
              className="btn-primary press flex items-center gap-1.5"
            >
              <Plus className="h-4 w-4" strokeWidth={2.5} aria-hidden="true" />
              Nova grupa
            </button>
          </WriteLock>
        )}
      </div>
      {canManage && <WriteLockNotice />}

      {creating && (
        <div className="mb-4">
          <GroupForm
            group={null}
            saving={create.isPending}
            error={formError}
            onCancel={() => setCreating(false)}
            onSubmit={async (v) => {
              setFormError(null);
              try {
                await create.mutateAsync(v);
                setCreating(false);
              } catch (err) {
                setFormError(modifierErrorMessage(err, 'Čuvanje nije uspelo.'));
              }
            }}
          />
        </div>
      )}

      {query.isLoading && (
        <p role="status" className="py-6 text-center text-sm text-gray-500 dark:text-gray-400">
          Učitavanje…
        </p>
      )}
      {query.isError && (
        <QueryErrorNotice error={query.error}>
          <p role="alert" className="py-6 text-center text-sm text-red-600 dark:text-red-400">
            Nije moguće učitati modifikatore.
          </p>
        </QueryErrorNotice>
      )}
      {!query.isLoading && !query.isError && groups.length === 0 && (
        <p className="py-4 text-sm text-gray-500 dark:text-gray-400">
          Još nema grupa modifikatora.
        </p>
      )}

      <div className="space-y-3">
        {groups.map((g) => (
          <GroupCard key={g.id} group={g} canManage={canManage} />
        ))}
      </div>
    </section>
  );
}
