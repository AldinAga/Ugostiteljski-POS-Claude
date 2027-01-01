'use client';
import { QueryErrorNotice } from '@/components/QueryErrorNotice';

import {
  FormEvent,
  KeyboardEvent as ReactKeyboardEvent,
  PointerEvent as ReactPointerEvent,
  useMemo,
  useRef,
  useState,
} from 'react';
import { useAuthStore } from '@/stores/auth-store';
import {
  useLocations,
  useAreas,
  useTables,
  useCreateTable,
  useUpdateTable,
  useDeactivateTable,
} from '@/hooks';
import { PERMISSIONS } from '@/lib/permissions';
import { usePermission } from '@/components/PermissionGate';
import { PageHeader } from '@/components/PageHeader';
import { WriteLock, WriteLockNotice } from '@/components/licence/WriteLock';
import { useLicenceRefusalText } from '@/hooks/useLicenceLocked';
import type { TableShape, VenueTable } from '@/types';

// The editor's own logical coordinate space. Chosen to match the grid
// seed.ts already lays tables out in (FLOOR_PLAN_SPACING=170, 4 columns,
// offset 90 -> tables land inside roughly 90..600 on each axis), so
// existing seeded floor plans open already inside the visible canvas
// instead of clustered in a corner. pos-web's own FloorPlan.tsx re-normalises
// positions to each area's bounding box for *display*, so it never depends
// on this exact scale -- only this editor needs one fixed frame of reference
// to convert a pointer position into a `position.x/y` to save.
const CANVAS_W = 1000;
const CANVAS_H = 620;

const inputClass =
  'min-h-11 rounded-lg border px-3 py-2 text-sm focus:outline-none focus-visible:ring-2 focus-visible:ring-primary-600 dark:border-slate-600 dark:bg-slate-900 dark:text-white';
const primaryButtonClass =
  'min-h-11 rounded-xl bg-primary-500 px-4 py-2 text-sm font-semibold text-on-primary shadow-sm transition hover:bg-primary-hover focus:outline-none focus-visible:ring-2 focus-visible:ring-primary-600 dark:focus-visible:ring-primary-500 disabled:opacity-50';

function clamp(value: number, min: number, max: number) {
  return Math.min(max, Math.max(min, value));
}

function tableLabel(table: VenueTable) {
  return table.name?.trim() || `Sto ${table.number}`;
}

const KEY_STEP = 10;
const KEY_STEP_LARGE = 50;

export default function TablesLayoutPage() {
  const tenantId = useAuthStore((s) => s.user?.tenantId ?? '');
  const canManage = usePermission(PERMISSIONS.SETTINGS_MANAGE);

  const locationsQuery = useLocations(
    tenantId,
    { activeOnly: true },
    { enabled: Boolean(tenantId) }
  );
  const locations = locationsQuery.data ?? [];
  const [locationId, setLocationId] = useState<string>('');
  const activeLocationId = locationId || locations[0]?.id || '';

  const areasQuery = useAreas(activeLocationId, { enabled: Boolean(activeLocationId) });
  const areas = areasQuery.data ?? [];
  const [areaId, setAreaId] = useState<string>('');
  const activeAreaId = areaId || areas[0]?.id || '';

  const tablesQuery = useTables(activeAreaId, undefined, { enabled: Boolean(activeAreaId) });
  const tables = tablesQuery.data ?? [];

  return (
    <div>
      <PageHeader
        title="Raspored stolova"
        description={
          canManage
            ? 'Prevucite sto da promenite njegovu poziciju na planu prostorije.'
            : 'Pregled rasporeda. Za izmenu je potrebno ovlašćenje settings.manage.'
        }
      />

      <div className="mb-4 flex flex-wrap gap-3">
        <select
          value={activeLocationId}
          onChange={(e) => {
            setLocationId(e.target.value);
            setAreaId('');
          }}
          className={inputClass}
          aria-label="Lokacija"
        >
          {locations.length === 0 && (
            <option value="">
              {locationsQuery.isLoading
                ? 'Učitavanje…'
                : locationsQuery.isError
                  ? 'Lokacije nisu učitane'
                  : 'Nema lokacija'}
            </option>
          )}
          {locations.map((loc) => (
            <option key={loc.id} value={loc.id}>
              {loc.name}
            </option>
          ))}
        </select>

        {areas.length > 0 && (
          <div className="flex flex-wrap gap-2">
            {areas.map((area) => (
              <button
                key={area.id}
                type="button"
                onClick={() => setAreaId(area.id)}
                aria-pressed={activeAreaId === area.id}
                className={`min-h-11 rounded-lg px-3 py-2 text-sm transition focus:outline-none focus-visible:ring-2 focus-visible:ring-primary-600 dark:focus-visible:ring-primary-500 ${
                  activeAreaId === area.id
                    ? 'bg-primary-500 text-on-primary shadow-sm'
                    : 'bg-white text-gray-700 shadow dark:bg-gray-800 dark:text-gray-200'
                }`}
              >
                {area.name}
              </button>
            ))}
          </div>
        )}
      </div>

      {(locationsQuery.isError || areasQuery.isError) && (
        <QueryErrorNotice error={locationsQuery.error ?? areasQuery.error}>
          <p role="alert" className="py-8 text-center text-red-700 dark:text-red-400">
            {locationsQuery.isError
              ? 'Nije moguće učitati lokacije.'
              : 'Nije moguće učitati prostorije.'}
          </p>
        </QueryErrorNotice>
      )}
      {tablesQuery.isLoading && (
        <p role="status" className="py-8 text-center text-gray-500 dark:text-gray-400">
          Učitavanje…
        </p>
      )}
      {tablesQuery.isError && (
        <QueryErrorNotice error={tablesQuery.error}>
          <p role="alert" className="py-8 text-center text-red-700 dark:text-red-400">
            Nije moguće učitati stolove.
          </p>
        </QueryErrorNotice>
      )}

      {activeAreaId && !tablesQuery.isLoading && !tablesQuery.isError && (
        <FloorPlanEditor areaId={activeAreaId} tables={tables} canManage={canManage} />
      )}

      {!activeAreaId && !areasQuery.isLoading && !areasQuery.isError && !locationsQuery.isError && (
        <p role="status" className="py-8 text-center text-gray-600 dark:text-gray-400">
          {activeLocationId ? 'Ova lokacija nema prostorija.' : 'Odaberite lokaciju.'}
        </p>
      )}
    </div>
  );
}

// ---------------------------------------------------------------------------
// Floor plan canvas: drag-to-reposition + add/edit/deactivate.
// ---------------------------------------------------------------------------

interface FloorPlanEditorProps {
  areaId: string;
  tables: VenueTable[];
  canManage: boolean;
}

function FloorPlanEditor({ areaId, tables, canManage }: FloorPlanEditorProps) {
  const canvasRef = useRef<HTMLDivElement>(null);
  const updateTable = useUpdateTable();
  const createTable = useCreateTable();
  const deactivateTable = useDeactivateTable();

  // Live position while a drag is in progress, keyed by table id. The table's own
  // `position` from the query is used as the source of truth otherwise -- this only
  // overrides it locally between pointerdown and the PUT settling, so a slow network
  // doesn't make the token snap backward mid-drag.
  const [dragPositions, setDragPositions] = useState<Record<string, { x: number; y: number }>>({});
  const draggingId = useRef<string | null>(null);
  const [editingTable, setEditingTable] = useState<VenueTable | 'new' | null>(null);
  // Moving or editing a table is a write: under a lapsed licence the tokens stay readable but inert.
  const refusal = useLicenceRefusalText();
  const editable = canManage && refusal === null;

  const visibleTables = useMemo(() => tables.filter((t) => t.isActive), [tables]);

  function positionOf(table: VenueTable): { x: number; y: number } {
    return (
      dragPositions[table.id] ?? {
        x: table.position?.x ?? CANVAS_W / 2,
        y: table.position?.y ?? CANVAS_H / 2,
      }
    );
  }

  function toCanvasPoint(clientX: number, clientY: number) {
    const rect = canvasRef.current?.getBoundingClientRect();
    if (!rect) return { x: CANVAS_W / 2, y: CANVAS_H / 2 };
    const fx = (clientX - rect.left) / rect.width;
    const fy = (clientY - rect.top) / rect.height;
    return {
      x: clamp(Math.round(fx * CANVAS_W), 0, CANVAS_W),
      y: clamp(Math.round(fy * CANVAS_H), 0, CANVAS_H),
    };
  }

  function clearDragPosition(id: string) {
    setDragPositions((prev) => {
      if (!(id in prev)) return prev;
      const next = { ...prev };
      delete next[id];
      return next;
    });
  }

  function handlePointerDown(table: VenueTable, event: ReactPointerEvent<HTMLButtonElement>) {
    if (!editable) return;
    event.currentTarget.setPointerCapture(event.pointerId);
    draggingId.current = table.id;
    setDragPositions((prev) => ({ ...prev, [table.id]: positionOf(table) }));
  }

  function handlePointerMove(event: ReactPointerEvent<HTMLButtonElement>) {
    const id = draggingId.current;
    if (!id) return;
    const point = toCanvasPoint(event.clientX, event.clientY);
    setDragPositions((prev) => ({ ...prev, [id]: point }));
  }

  // A tap and a drag both fire pointerdown -> pointerup on the same element, so this is also
  // where "was this a click, not a drag?" gets decided -- by comparing the released position
  // against where the table actually started, not by a separate click handler (which would
  // double-fire alongside pointerup on touch devices).
  function handlePointerUp(table: VenueTable, event: ReactPointerEvent<HTMLButtonElement>) {
    if (draggingId.current !== table.id) return;
    draggingId.current = null;
    event.currentTarget.releasePointerCapture(event.pointerId);

    const point = dragPositions[table.id];
    const original = { x: table.position?.x ?? CANVAS_W / 2, y: table.position?.y ?? CANVAS_H / 2 };
    const moved =
      point && (Math.abs(point.x - original.x) >= 2 || Math.abs(point.y - original.y) >= 2);

    if (!moved || !point) {
      clearDragPosition(table.id);
      if (editable) setEditingTable(table);
      return;
    }

    // Keep showing the dragged-to position (rather than snapping back to the stale query
    // value) until the mutation settles and the refetched table carries it for real.
    updateTable.mutate(
      { id: table.id, data: { position: point } },
      { onSettled: () => clearDragPosition(table.id) }
    );
  }

  // Keyboard alternative to dragging: arrows nudge the table, Shift moves in larger steps,
  // Enter/Space opens the edit form. Each press saves, same as a finished drag.
  function handleKeyDown(table: VenueTable, event: ReactKeyboardEvent<HTMLButtonElement>) {
    if (!editable) return;
    if (event.key === 'Enter' || event.key === ' ') {
      event.preventDefault();
      setEditingTable(table);
      return;
    }
    const step = event.shiftKey ? KEY_STEP_LARGE : KEY_STEP;
    const delta: Record<string, [number, number]> = {
      ArrowLeft: [-step, 0],
      ArrowRight: [step, 0],
      ArrowUp: [0, -step],
      ArrowDown: [0, step],
    };
    const d = delta[event.key];
    if (!d) return;
    event.preventDefault();
    const cur = positionOf(table);
    const point = {
      x: clamp(cur.x + d[0], 0, CANVAS_W),
      y: clamp(cur.y + d[1], 0, CANVAS_H),
    };
    if (point.x === cur.x && point.y === cur.y) return;
    setDragPositions((prev) => ({ ...prev, [table.id]: point }));
    updateTable.mutate(
      { id: table.id, data: { position: point } },
      { onSettled: () => clearDragPosition(table.id) }
    );
  }

  return (
    <div>
      {canManage && <WriteLockNotice />}
      <div
        ref={canvasRef}
        className="relative w-full overflow-hidden rounded-2xl border border-gray-200 bg-gradient-to-br from-white to-gray-50 shadow-inner dark:border-slate-700 dark:from-slate-800 dark:to-slate-900"
        style={{
          aspectRatio: `${CANVAS_W} / ${CANVAS_H}`,
          backgroundImage: 'radial-gradient(circle, rgba(148,163,184,0.35) 1px, transparent 1px)',
          backgroundSize: '28px 28px',
        }}
      >
        {visibleTables.length === 0 && (
          <p
            role="status"
            className="absolute inset-0 flex items-center justify-center text-sm text-gray-600 dark:text-gray-400"
          >
            Nema stolova u ovoj prostoriji.
          </p>
        )}

        {visibleTables.map((table) => {
          const pos = positionOf(table);
          const isDragging = draggingId.current === table.id;
          const shape = table.settings?.shape ?? 'round';
          return (
            <button
              key={table.id}
              type="button"
              onPointerDown={(e) => handlePointerDown(table, e)}
              onPointerMove={handlePointerMove}
              onPointerUp={(e) => handlePointerUp(table, e)}
              onKeyDown={(e) => handleKeyDown(table, e)}
              aria-label={`${tableLabel(table)}, ${table.capacity} mesta, ${STATUS_LABEL[table.status]}, pozicija ${pos.x}, ${pos.y}${
                editable ? '. Strelicama pomerite sto, Enter za uređivanje.' : ''
              }`}
              className={`group absolute flex -translate-x-1/2 -translate-y-1/2 flex-col focus:outline-none focus-visible:ring-4 focus-visible:ring-primary-600 dark:focus-visible:ring-primary-500 items-center justify-center border-2 bg-gradient-to-br from-white to-slate-200 text-center transition-shadow dark:from-slate-500 dark:to-slate-700 ${SHAPE_CLASS[shape]} ${
                isDragging
                  ? 'z-10 scale-110 cursor-grabbing shadow-xl'
                  : 'cursor-grab shadow-md hover:shadow-lg'
              } ${STATUS_RING[table.status]}`}
              style={{
                left: `${(pos.x / CANVAS_W) * 100}%`,
                top: `${(pos.y / CANVAS_H) * 100}%`,
                ...SHAPE_SIZE[shape],
              }}
            >
              <span className="bg-gradient-to-b from-gray-800 to-gray-600 bg-clip-text text-lg font-bold text-transparent dark:from-white dark:to-gray-300">
                {table.number}
              </span>
              <span className="text-[10px] text-gray-600 dark:text-gray-300">{table.capacity}</span>
              <span className="pointer-events-none absolute -bottom-6 whitespace-nowrap text-xs text-gray-600 opacity-0 transition-opacity group-hover:opacity-100 group-focus-visible:opacity-100 dark:text-gray-400">
                {tableLabel(table)}
              </span>
            </button>
          );
        })}
      </div>

      <div className="mt-3 flex flex-wrap items-center justify-between gap-3">
        <Legend />
        {canManage && (
          <WriteLock>
            <button
              type="button"
              className={primaryButtonClass}
              onClick={() => setEditingTable('new')}
            >
              + Novi sto
            </button>
          </WriteLock>
        )}
      </div>

      {editingTable && (
        <TableFormModal
          areaId={areaId}
          table={editingTable === 'new' ? null : editingTable}
          onClose={() => setEditingTable(null)}
          onCreate={(data) => createTable.mutateAsync(data)}
          onUpdate={(id, data) => updateTable.mutateAsync({ id, data })}
          onDeactivate={(id) => deactivateTable.mutateAsync({ id, areaId })}
        />
      )}
    </div>
  );
}

const SHAPE_CLASS: Record<TableShape, string> = {
  round: 'rounded-full',
  square: 'rounded-lg',
  rectangle: 'rounded-lg',
};

// Fixed pixel sizes rather than the old one-size clamp(): a shape choice should be
// visually obvious on the plan, not just a corner-radius change on the same circle.
const SHAPE_SIZE: Record<TableShape, { width: string; height: string }> = {
  round: { width: 'clamp(52px, 8vw, 84px)', height: 'clamp(52px, 8vw, 84px)' },
  square: { width: 'clamp(52px, 8vw, 84px)', height: 'clamp(52px, 8vw, 84px)' },
  rectangle: { width: 'clamp(76px, 12vw, 128px)', height: 'clamp(44px, 6vw, 64px)' },
};

const SHAPE_LABEL: Record<TableShape, string> = {
  round: 'Okrugli',
  square: 'Kvadratni',
  rectangle: 'Pravougaoni',
};

const STATUS_RING: Record<VenueTable['status'], string> = {
  available: 'border-emerald-500',
  occupied: 'border-red-500',
  reserved: 'border-amber-500',
  cleaning: 'border-gray-400 border-dashed',
  maintenance: 'border-gray-400 border-dashed',
  closed: 'border-gray-400 border-dashed',
};

const STATUS_LABEL: Record<VenueTable['status'], string> = {
  available: 'slobodan',
  occupied: 'zauzet',
  reserved: 'rezervisan',
  cleaning: 'čišćenje',
  maintenance: 'održavanje',
  closed: 'zatvoren',
};

const STATUS_LEGEND: { status: VenueTable['status']; label: string }[] = [
  { status: 'available', label: 'Slobodan' },
  { status: 'occupied', label: 'Zauzet' },
  { status: 'reserved', label: 'Rezervisan' },
  { status: 'cleaning', label: 'Van upotrebe' },
];

function Legend() {
  return (
    <div className="flex flex-wrap gap-4 text-xs text-gray-600 dark:text-gray-400">
      {STATUS_LEGEND.map(({ status, label }) => (
        <span key={status} className="flex items-center gap-1.5">
          <span className={`inline-block h-3 w-3 rounded-full border-2 ${STATUS_RING[status]}`} />
          {label}
        </span>
      ))}
    </div>
  );
}

// ---------------------------------------------------------------------------
// Add/edit modal
// ---------------------------------------------------------------------------

interface TableFormModalProps {
  areaId: string;
  table: VenueTable | null;
  onClose: () => void;
  onCreate: (data: {
    areaId: string;
    number: number;
    name?: string;
    capacity?: number;
    settings?: { shape?: TableShape };
  }) => Promise<unknown>;
  onUpdate: (
    id: string,
    data: { number?: number; name?: string; capacity?: number; settings?: { shape?: TableShape } }
  ) => Promise<unknown>;
  onDeactivate: (id: string) => Promise<unknown>;
}

function TableFormModal({
  areaId,
  table,
  onClose,
  onCreate,
  onUpdate,
  onDeactivate,
}: TableFormModalProps) {
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [numberInvalid, setNumberInvalid] = useState(false);
  const [shape, setShape] = useState<TableShape>(table?.settings?.shape ?? 'round');

  async function onSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setError(null);
    setNumberInvalid(false);
    const form = new FormData(event.currentTarget);
    const number = Number(form.get('number'));
    const name = String(form.get('name') ?? '').trim();
    const capacity = Number(form.get('capacity'));

    if (!Number.isInteger(number) || number < 1) {
      setNumberInvalid(true);
      setError('Broj stola mora biti pozitivan ceo broj.');
      return;
    }

    // Spread the table's existing settings first so this save never clobbers some
    // other settings key a future feature might add there -- shape is the only one
    // this form knows about, but it isn't necessarily the only one that exists.
    const settings = { ...table?.settings, shape };

    setSaving(true);
    try {
      if (table) {
        await onUpdate(table.id, {
          number,
          name: name || undefined,
          capacity: capacity || undefined,
          settings,
        });
      } else {
        await onCreate({
          areaId,
          number,
          name: name || undefined,
          capacity: capacity || undefined,
          settings,
        });
      }
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Čuvanje nije uspelo.');
    } finally {
      setSaving(false);
    }
  }

  async function handleDeactivate() {
    if (!table) return;
    if (!confirm(`Deaktivirati ${tableLabel(table)}?`)) return;
    setSaving(true);
    try {
      await onDeactivate(table.id);
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Deaktivacija nije uspela.');
      setSaving(false);
    }
  }

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4 backdrop-blur-sm"
      role="dialog"
      aria-modal="true"
      aria-labelledby="table-form-title"
    >
      <>
        <form
          onSubmit={onSubmit}
          className="max-h-[90vh] w-full max-w-sm overflow-y-auto rounded-2xl bg-white p-6 shadow-xl dark:bg-gray-800"
        >
          <h2
            id="table-form-title"
            className="mb-4 text-lg font-semibold text-gray-900 dark:text-white"
          >
            {table ? `Uredi ${tableLabel(table)}` : 'Novi sto'}
          </h2>

          <WriteLockNotice />
          <WriteLock>
            <div className="grid gap-3">
              <div className="flex flex-col">
                <label htmlFor="number" className="mb-1 text-xs text-gray-600 dark:text-gray-400">
                  Broj stola
                </label>
                <input
                  id="number"
                  name="number"
                  type="number"
                  min={1}
                  required
                  aria-invalid={numberInvalid || undefined}
                  aria-describedby={numberInvalid ? 'table-form-error' : undefined}
                  defaultValue={table?.number}
                  className={inputClass}
                />
              </div>
              <div className="flex flex-col">
                <label htmlFor="name" className="mb-1 text-xs text-gray-600 dark:text-gray-400">
                  Naziv (opciono)
                </label>
                <input
                  id="name"
                  name="name"
                  defaultValue={table?.name ?? ''}
                  className={inputClass}
                />
              </div>
              <div className="flex flex-col">
                <label htmlFor="capacity" className="mb-1 text-xs text-gray-600 dark:text-gray-400">
                  Kapacitet (broj mesta)
                </label>
                <input
                  id="capacity"
                  name="capacity"
                  type="number"
                  min={1}
                  defaultValue={table?.capacity ?? 4}
                  className={inputClass}
                />
              </div>
              <div className="flex flex-col">
                <span className="mb-1 text-xs text-gray-600 dark:text-gray-400">Oblik stola</span>
                <div className="grid grid-cols-3 gap-2">
                  {(Object.keys(SHAPE_LABEL) as TableShape[]).map((option) => (
                    <button
                      key={option}
                      type="button"
                      onClick={() => setShape(option)}
                      aria-pressed={shape === option}
                      className={`flex flex-col items-center gap-1.5 rounded-lg border-2 py-2.5 text-xs transition ${
                        shape === option
                          ? 'border-primary-500 bg-primary-50 text-primary-700 dark:bg-primary-900/30 dark:text-primary-300'
                          : 'border-transparent bg-gray-100 text-gray-600 hover:bg-gray-200 dark:bg-slate-700 dark:text-gray-300 dark:hover:bg-slate-600'
                      }`}
                    >
                      <span
                        aria-hidden="true"
                        className={`border-2 border-current ${
                          option === 'round'
                            ? 'h-6 w-6 rounded-full'
                            : option === 'square'
                              ? 'h-6 w-6 rounded-md'
                              : 'h-5 w-8 rounded-md'
                        }`}
                      />
                      {SHAPE_LABEL[option]}
                    </button>
                  ))}
                </div>
              </div>
            </div>
          </WriteLock>

          {error && (
            <p
              id="table-form-error"
              role="alert"
              className="mt-3 text-sm text-red-700 dark:text-red-400"
            >
              {error}
            </p>
          )}

          <div className="mt-5 flex items-center justify-between gap-2">
            {table ? (
              <WriteLock>
                <button
                  type="button"
                  onClick={handleDeactivate}
                  disabled={saving}
                  className="min-h-11 rounded px-2 text-sm text-red-700 hover:underline focus:outline-none focus-visible:ring-2 focus-visible:ring-red-600 disabled:opacity-50 dark:text-red-400"
                >
                  Deaktiviraj
                </button>
              </WriteLock>
            ) : (
              <span />
            )}
            <div className="flex gap-2">
              <button
                type="button"
                onClick={onClose}
                disabled={saving}
                className="min-h-11 rounded-lg border px-4 py-2 text-sm focus:outline-none focus-visible:ring-2 focus-visible:ring-primary-600 dark:border-gray-600 dark:text-gray-200"
              >
                Otkaži
              </button>
              <WriteLock>
                <button type="submit" disabled={saving} className={primaryButtonClass}>
                  {saving ? 'Čuvanje…' : 'Sačuvaj'}
                </button>
              </WriteLock>
            </div>
          </div>
        </form>
      </>
    </div>
  );
}
