'use client';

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
import type { TableSettings, TableShape, VenueTable } from '@/types';
import { TABLE_SIZE_DEFAULTS, clampSize, sizeBounds, type TableSize } from '@pos/contracts';
import { effectiveSize, labelRoomPercent, shapeOf } from '@/lib/table-size';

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

// Tables whose centres are closer than this vertically (canvas units) count as one row when
// working out how wide a name may grow; see labelRoomPercent.
const LABEL_ROW_BAND = 75;

// Shift+arrow on the resize handle: canvas units per key press.
const KEY_RESIZE_STEP = 16;

const inputClass =
  'rounded-lg border px-3 py-2 text-sm dark:border-slate-600 dark:bg-slate-900 dark:text-white';
const primaryButtonClass =
  'rounded-lg bg-gradient-to-b from-primary-500 to-primary-700 px-4 py-2 text-sm font-medium text-white shadow-sm shadow-primary-900/20 transition hover:from-primary-400 hover:to-primary-600 focus:outline-none focus-visible:ring-2 focus-visible:ring-primary-400 disabled:opacity-50';

function clamp(value: number, min: number, max: number) {
  return Math.min(max, Math.max(min, value));
}

function tableLabel(table: VenueTable) {
  return table.name?.trim() || `Sto ${table.number}`;
}

export default function TablesLayoutPage() {
  const tenantId = useAuthStore((s) => s.user?.tenantId ?? '');
  const canManage = usePermission(PERMISSIONS.SETTINGS_MANAGE);

  const locationsQuery = useLocations(tenantId, { activeOnly: true }, { enabled: Boolean(tenantId) });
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
      <div className="mb-6">
        <h1 className="bg-gradient-to-r from-primary-700 to-primary-500 bg-clip-text text-2xl font-bold text-transparent dark:from-primary-300 dark:to-primary-500">
          Raspored stolova
        </h1>
        <p className="mt-1 text-sm text-gray-500 dark:text-gray-400">
          {canManage
            ? 'Prevucite sto da promijenite njegovu poziciju na planu prostorije.'
            : 'Pregled rasporeda. Za izmjenu je potrebno ovlaštenje settings.manage.'}
        </p>
      </div>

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
          {locations.length === 0 && <option value="">Nema lokacija</option>}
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
                className={`rounded-lg px-3 py-2 text-sm transition ${
                  activeAreaId === area.id
                    ? 'bg-gradient-to-b from-primary-500 to-primary-700 text-white shadow-sm'
                    : 'bg-white text-gray-700 shadow dark:bg-gray-800 dark:text-gray-200'
                }`}
              >
                {area.name}
              </button>
            ))}
          </div>
        )}
      </div>

      {tablesQuery.isLoading && (
        <p role="status" className="py-8 text-center text-gray-500 dark:text-gray-400">
          Učitavanje…
        </p>
      )}
      {tablesQuery.isError && (
        <p role="alert" className="py-8 text-center text-red-600">
          Nije moguće učitati stolove.
        </p>
      )}

      {activeAreaId && !tablesQuery.isLoading && !tablesQuery.isError && (
        <FloorPlanEditor areaId={activeAreaId} tables={tables} canManage={canManage} />
      )}

      {!activeAreaId && !areasQuery.isLoading && (
        <p className="py-8 text-center text-gray-500 dark:text-gray-400">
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
  const [dragPositions, setDragPositions] = useState<Record<string, { x: number; y: number }>>(
    {}
  );
  const draggingId = useRef<string | null>(null);

  // The table whose resize handle is showing. Set on pointerdown/focus, so both a tap and the
  // keyboard select; cleared by pressing the empty canvas.
  const [selectedId, setSelectedId] = useState<string | null>(null);
  // Live size while a resize is in progress (pointer drag or held-down arrow keys), keyed by
  // table id -- same idea as dragPositions: the table follows the pointer without waiting for
  // the PUT, and the override is dropped once the save settles.
  const [liveSizes, setLiveSizes] = useState<Record<string, TableSize>>({});
  // Mirror of liveSizes for callbacks that run after a render has moved on (a save settling).
  const liveSizesRef = useRef(liveSizes);
  liveSizesRef.current = liveSizes;
  // What a resize in progress needs to survive across pointer events: which table, and how far
  // the pointer was from the table's corner when it grabbed the handle, so the first move does
  // not jump the corner to the pointer.
  const resizingId = useRef<string | null>(null);
  const grabOffset = useRef({ dx: 0, dy: 0 });
  const [editingTable, setEditingTable] = useState<VenueTable | 'new' | null>(null);

  const visibleTables = useMemo(() => tables.filter((t) => t.isActive), [tables]);

  function positionOf(table: VenueTable): { x: number; y: number } {
    return dragPositions[table.id] ?? { x: table.position?.x ?? CANVAS_W / 2, y: table.position?.y ?? CANVAS_H / 2 };
  }

  function sizeOf(table: VenueTable): TableSize {
    return liveSizes[table.id] ?? effectiveSize(table);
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
    if (!canManage) return;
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
    const moved = point && (Math.abs(point.x - original.x) >= 2 || Math.abs(point.y - original.y) >= 2);

    if (!moved || !point) {
      clearDragPosition(table.id);
      if (canManage) setEditingTable(table);
      return;
    }

    // Keep showing the dragged-to position (rather than snapping back to the stale query
    // value) until the mutation settles and the refetched table carries it for real.
    updateTable.mutate(
      { id: table.id, data: { position: point } },
      { onSettled: () => clearDragPosition(table.id) }
    );
  }

  // Drops the live size once a save has settled -- but only if it is still the size that was
  // saved. If the user kept resizing while the PUT was in flight, the live size is newer than
  // what the server confirmed, and clearing it would flicker the table back to a stale size.
  function clearLiveSizeIfSettled(id: string, saved: TableSize) {
    const live = liveSizesRef.current[id];
    if (live && (live.w !== saved.w || live.h !== saved.h)) return;
    clearLiveSize(id);
  }

  function clearLiveSize(id: string) {
    setLiveSizes((prev) => {
      if (!(id in prev)) return prev;
      const next = { ...prev };
      delete next[id];
      return next;
    });
  }

  function saveSize(table: VenueTable, size: TableSize) {
    const current = effectiveSize(table);
    if (size.w === current.w && size.h === current.h) {
      clearLiveSize(table.id);
      return;
    }
    // Spread the existing settings so this save keeps shape and any other key. Only settings
    // goes over the wire: a resize never carries a position, so it cannot move the table.
    updateTable.mutate(
      { id: table.id, data: { settings: { ...table.settings, size } } },
      { onSettled: () => clearLiveSizeIfSettled(table.id, size) }
    );
  }

  // The handle sits on the table's bottom-right corner and the table grows around its centre,
  // so the pointer's distance from the centre is half the new width/height. Position is
  // untouched.
  function handleResizeDown(table: VenueTable, event: ReactPointerEvent<HTMLButtonElement>) {
    if (!canManage) return;
    // The handle is a sibling of the table button, but stop here anyway: nothing above it may
    // read this press as the start of a move.
    event.stopPropagation();
    event.currentTarget.setPointerCapture?.(event.pointerId);
    resizingId.current = table.id;
    const pointer = toCanvasPoint(event.clientX, event.clientY);
    const pos = positionOf(table);
    const size = sizeOf(table);
    grabOffset.current = {
      dx: pointer.x - (pos.x + size.w / 2),
      dy: pointer.y - (pos.y + size.h / 2),
    };
    setLiveSizes((prev) => ({ ...prev, [table.id]: size }));
  }

  // The browser took the gesture away (touch scroll, a system dialog, the element unmounting) or
  // pointer capture was lost: nothing was confirmed, so nothing is saved and the table goes back
  // to the size it has on the server.
  function handleResizeCancel(table: VenueTable) {
    if (resizingId.current !== table.id) return;
    resizingId.current = null;
    clearLiveSize(table.id);
  }

  function handleResizeMove(table: VenueTable, event: ReactPointerEvent<HTMLButtonElement>) {
    if (resizingId.current !== table.id) return;
    const point = toCanvasPoint(event.clientX, event.clientY);
    const pos = positionOf(table);
    const size = clampSize(shapeOf(table), {
      w: 2 * (point.x - grabOffset.current.dx - pos.x),
      h: 2 * (point.y - grabOffset.current.dy - pos.y),
    });
    setLiveSizes((prev) => ({ ...prev, [table.id]: size }));
  }

  function handleResizeUp(table: VenueTable, event: ReactPointerEvent<HTMLButtonElement>) {
    if (resizingId.current !== table.id) return;
    resizingId.current = null;
    event.currentTarget.releasePointerCapture?.(event.pointerId);
    saveSize(table, sizeOf(table));
  }

  // Keyboard path (the pointer path needs a pointer): Shift+arrows grow/shrink the table.
  // Plain arrows are left alone so they keep scrolling the page. Live while keys are held,
  // saved once when the key is released, so a held key is one PUT and not dozens.
  function handleResizeKeyDown(table: VenueTable, event: ReactKeyboardEvent<HTMLButtonElement>) {
    if (!canManage || !event.shiftKey) return;
    const delta: Record<string, [number, number]> = {
      ArrowRight: [KEY_RESIZE_STEP, 0],
      ArrowLeft: [-KEY_RESIZE_STEP, 0],
      ArrowDown: [0, KEY_RESIZE_STEP],
      ArrowUp: [0, -KEY_RESIZE_STEP],
    };
    const d = delta[event.key];
    if (!d) return;
    event.preventDefault();
    const current = sizeOf(table);
    const next = clampSize(shapeOf(table), { w: current.w + d[0], h: current.h + d[1] });
    setLiveSizes((prev) => ({ ...prev, [table.id]: next }));
  }

  function handleResizeKeyUp(table: VenueTable, event: ReactKeyboardEvent<HTMLButtonElement>) {
    if (!canManage || !event.key.startsWith('Arrow') || !(table.id in liveSizes)) return;
    saveSize(table, sizeOf(table));
  }

  return (
    <div>
      <div
        ref={canvasRef}
        onPointerDown={(e) => {
          if (e.target === e.currentTarget) setSelectedId(null);
        }}
        className="relative w-full overflow-hidden rounded-2xl border border-gray-200 bg-gradient-to-br from-white to-gray-50 shadow-inner dark:border-slate-700 dark:from-slate-800 dark:to-slate-900"
        style={{
          aspectRatio: `${CANVAS_W} / ${CANVAS_H}`,
          backgroundImage:
            'radial-gradient(circle, rgba(148,163,184,0.35) 1px, transparent 1px)',
          backgroundSize: '28px 28px',
          // Lets a table's name size itself against the canvas (cqw), not the viewport.
          containerType: 'inline-size',
        }}
      >
        {visibleTables.length === 0 && (
          <p className="absolute inset-0 flex items-center justify-center text-sm text-gray-400">
            Nema stolova u ovoj prostoriji.
          </p>
        )}

        {visibleTables.map((table) => {
          const pos = positionOf(table);
          const isDragging = draggingId.current === table.id;
          const shape = shapeOf(table);
          const size = sizeOf(table);
          const label = tableLabel(table);
          const showHandle = canManage && selectedId === table.id;
          const labelRoom = labelRoomPercent(
            { id: table.id, x: pos.x, y: pos.y },
            visibleTables.map((t) => ({ id: t.id, ...positionOf(t) })),
            CANVAS_W,
            LABEL_ROW_BAND
          );
          return (
            // The box carries position and size and the token button fills it. They are
            // separate so the resize handle (also a button) can sit on the corner without
            // being nested inside another button.
            <div
              key={table.id}
              className="absolute -translate-x-1/2 -translate-y-1/2"
              style={{
                left: `${(pos.x / CANVAS_W) * 100}%`,
                top: `${(pos.y / CANVAS_H) * 100}%`,
                width: `${(size.w / CANVAS_W) * 100}%`,
                height: `${(size.h / CANVAS_H) * 100}%`,
                // Never smaller than a fingertip (48px, as on the POS), however small the canvas is.
                minWidth: 48,
                minHeight: 48,
              }}
            >
              <button
                type="button"
                onPointerDown={(e) => {
                  setSelectedId(table.id);
                  handlePointerDown(table, e);
                }}
                onPointerMove={handlePointerMove}
                onPointerUp={(e) => handlePointerUp(table, e)}
                onFocus={() => setSelectedId(table.id)}
                aria-label={`${table.number}, ${label}`}
                className={`flex h-full w-full flex-col items-center justify-center border-2 bg-gradient-to-br from-white to-slate-200 text-center transition-shadow dark:from-slate-500 dark:to-slate-700 ${SHAPE_CLASS[shape]} ${
                  isDragging
                    ? 'z-10 scale-110 cursor-grabbing shadow-xl'
                    : 'cursor-grab shadow-md hover:shadow-lg'
                } ${STATUS_RING[table.status]}`}
              >
                <span className="bg-gradient-to-b from-gray-800 to-gray-600 bg-clip-text text-lg font-bold text-transparent dark:from-white dark:to-gray-300">
                  {table.number}
                </span>
                <span className="text-[10px] text-gray-500 dark:text-gray-400">
                  {table.capacity}
                </span>
              </button>
              {/* The name is always shown (it used to appear on hover only). It is at least as
                  wide as the table and grows into the free space beside it; ellipsis only when
                  even that is not enough, with the full name in the title. */}
              <span
                title={label}
                className="pointer-events-none absolute left-1/2 top-full mt-1 -translate-x-1/2 truncate text-center text-xs text-gray-600 dark:text-gray-300"
                style={{ minWidth: '100%', maxWidth: `max(100%, ${labelRoom}cqw)` }}
              >
                {label}
              </span>
              {showHandle && (
                <button
                  type="button"
                  data-testid="resize-handle"
                  aria-label={`Promijeni veličinu stola ${table.number}`}
                  title="Prevucite za promjenu veličine (ili Shift + strelice)"
                  onPointerDown={(e) => handleResizeDown(table, e)}
                  onPointerMove={(e) => handleResizeMove(table, e)}
                  onPointerUp={(e) => handleResizeUp(table, e)}
                  onPointerCancel={() => handleResizeCancel(table)}
                  onLostPointerCapture={() => handleResizeCancel(table)}
                  onKeyDown={(e) => handleResizeKeyDown(table, e)}
                  onKeyUp={(e) => handleResizeKeyUp(table, e)}
                  // A 20px square is all that is drawn, but a finger needs more: on coarse pointers
                  // the (transparent) button grows to 44px around the same corner.
                  className="group absolute bottom-0 right-0 z-20 flex h-5 w-5 translate-x-1/2 translate-y-1/2 cursor-nwse-resize touch-none items-center justify-center focus:outline-none [@media(pointer:coarse)]:h-11 [@media(pointer:coarse)]:w-11"
                >
                  <span className="pointer-events-none h-5 w-5 rounded-sm border-2 border-primary-500 bg-white shadow group-focus-visible:ring-2 group-focus-visible:ring-primary-400 dark:bg-slate-800" />
                </button>
              )}
            </div>
          );
        })}
      </div>

      <div className="mt-3 flex flex-wrap items-center justify-between gap-3">
        <Legend />
        {canManage && (
          <button type="button" className={primaryButtonClass} onClick={() => setEditingTable('new')}>
            + Novi sto
          </button>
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

const STATUS_LEGEND: { status: VenueTable['status']; label: string }[] = [
  { status: 'available', label: 'Slobodan' },
  { status: 'occupied', label: 'Zauzet' },
  { status: 'reserved', label: 'Rezervisan' },
  { status: 'cleaning', label: 'Van upotrebe' },
];

function Legend() {
  return (
    <div className="flex flex-wrap gap-4 text-xs text-gray-500 dark:text-gray-400">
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
    settings?: TableSettings;
  }) => Promise<unknown>;
  onUpdate: (
    id: string,
    data: { number?: number; name?: string | null; capacity?: number; settings?: TableSettings }
  ) => Promise<unknown>;
  onDeactivate: (id: string) => Promise<unknown>;
}

function TableFormModal({ areaId, table, onClose, onCreate, onUpdate, onDeactivate }: TableFormModalProps) {
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const originalShape: TableShape = table ? shapeOf(table) : 'round';
  const [shape, setShape] = useState<TableShape>(originalShape);
  // The size fields are text so a half-typed number is not fought by the input. They start at
  // the table's effective size (stored or the shape's default); sizeTouched records whether
  // the user ever edited them, so an untouched default is never written as an explicit size.
  const initialSize = table ? effectiveSize(table) : TABLE_SIZE_DEFAULTS[shape];
  const [width, setWidth] = useState(String(initialSize.w));
  const [height, setHeight] = useState(String(initialSize.h));
  const [sizeTouched, setSizeTouched] = useState(false);

  function chooseShape(next: TableShape) {
    if (next === shape) return;
    setShape(next);
    // A different shape has a different default footprint (and a round one a single
    // diameter), so the old numbers would be meaningless. Start from the new default.
    setWidth(String(TABLE_SIZE_DEFAULTS[next].w));
    setHeight(String(TABLE_SIZE_DEFAULTS[next].h));
    setSizeTouched(false);
  }

  async function onSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setError(null);
    const form = new FormData(event.currentTarget);
    const number = Number(form.get('number'));
    const name = String(form.get('name') ?? '').trim();
    const capacity = Number(form.get('capacity'));

    if (!Number.isInteger(number) || number < 1) {
      setError('Broj stola mora biti pozitivan cijeli broj.');
      return;
    }

    // Spread the table's existing settings first so this save never clobbers some
    // other settings key a future feature might add there -- shape and size are the only
    // ones this form knows about, but they aren't necessarily the only ones that exist.
    const settings: TableSettings = { ...table?.settings, shape };
    if (sizeTouched) {
      const w = Number(width);
      const h = shape === 'round' ? w : Number(height);
      const b = sizeBounds(shape);
      if (
        !Number.isFinite(w) ||
        !Number.isFinite(h) ||
        width.trim() === '' ||
        height.trim() === ''
      ) {
        setError('Širina i visina moraju biti brojevi.');
        return;
      }
      if (shape === 'round') {
        if (w < b.minW || w > b.maxW) {
          setError(`Prečnik mora biti između ${b.minW} i ${b.maxW}.`);
          return;
        }
      } else if (w < b.minW || w > b.maxW) {
        setError(`Širina mora biti između ${b.minW} i ${b.maxW}.`);
        return;
      } else if (h < b.minH || h > b.maxH) {
        setError(`Visina mora biti između ${b.minH} i ${b.maxH}.`);
        return;
      }
      settings.size = { w: Math.round(w), h: Math.round(h) };
    } else if (shape !== originalShape) {
      // Shape changed and the size was not re-entered: the old size was for the old shape.
      delete settings.size;
    }

    setSaving(true);
    try {
      if (table) {
        await onUpdate(table.id, {
          number,
          // null (not undefined) when cleared: undefined is dropped from the JSON body, so the
          // server never heard about it and the old name stayed.
          name: name || null,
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
      setError(err instanceof Error ? err.message : 'Spremanje nije uspjelo.');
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
      setError(err instanceof Error ? err.message : 'Deaktivacija nije uspjela.');
      setSaving(false);
    }
  }

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 backdrop-blur-sm"
      role="dialog"
      aria-modal="true"
    >
      <form
        onSubmit={onSubmit}
        className="w-full max-w-sm rounded-2xl bg-white p-6 shadow-xl dark:bg-gray-800"
      >
        <h2 className="mb-4 text-lg font-semibold text-gray-900 dark:text-white">
          {table ? `Uredi ${tableLabel(table)}` : 'Novi sto'}
        </h2>

        <div className="grid gap-3">
          <div className="flex flex-col">
            <label htmlFor="number" className="mb-1 text-xs text-gray-500 dark:text-gray-400">
              Broj stola
            </label>
            <input
              id="number"
              name="number"
              type="number"
              min={1}
              required
              defaultValue={table?.number}
              className={inputClass}
            />
          </div>
          <div className="flex flex-col">
            <label htmlFor="name" className="mb-1 text-xs text-gray-500 dark:text-gray-400">
              Naziv (opciono)
            </label>
            <input
              id="name"
              name="name"
              maxLength={100}
              defaultValue={table?.name ?? ''}
              className={inputClass}
            />
          </div>
          <div className="flex flex-col">
            <label htmlFor="capacity" className="mb-1 text-xs text-gray-500 dark:text-gray-400">
              Kapacitet (broj mjesta)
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
            <span className="mb-1 text-xs text-gray-500 dark:text-gray-400">Oblik stola</span>
            <div className="grid grid-cols-3 gap-2">
              {(Object.keys(SHAPE_LABEL) as TableShape[]).map((option) => (
                <button
                  key={option}
                  type="button"
                  onClick={() => chooseShape(option)}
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
          {/* A round table has one diameter; the others have a width and a height. Bounds (half to
              three times the shape's default) are checked in onSubmit, with a Serbian message, and
              again by cloud-api; no min/max attributes, since the browser's own validation bubble
              would pre-empt that message. */}
          {shape === 'round' ? (
            <div className="flex flex-col">
              <label
                htmlFor="table-diameter"
                className="mb-1 text-xs text-gray-500 dark:text-gray-400"
              >
                Prečnik
              </label>
              <input
                id="table-diameter"
                type="number"
                inputMode="numeric"
                value={width}
                onChange={(e) => {
                  setWidth(e.target.value);
                  setHeight(e.target.value);
                  setSizeTouched(true);
                }}
                className={inputClass}
              />
            </div>
          ) : (
            <div className="grid grid-cols-2 gap-3">
              <div className="flex flex-col">
                <label
                  htmlFor="table-width"
                  className="mb-1 text-xs text-gray-500 dark:text-gray-400"
                >
                  Širina
                </label>
                <input
                  id="table-width"
                  type="number"
                  inputMode="numeric"
                  value={width}
                  onChange={(e) => {
                    setWidth(e.target.value);
                    setSizeTouched(true);
                  }}
                  className={inputClass}
                />
              </div>
              <div className="flex flex-col">
                <label
                  htmlFor="table-height"
                  className="mb-1 text-xs text-gray-500 dark:text-gray-400"
                >
                  Visina
                </label>
                <input
                  id="table-height"
                  type="number"
                  inputMode="numeric"
                  value={height}
                  onChange={(e) => {
                    setHeight(e.target.value);
                    setSizeTouched(true);
                  }}
                  className={inputClass}
                />
              </div>
            </div>
          )}
        </div>

        {error && (
          <p role="alert" className="mt-3 text-sm text-red-600">
            {error}
          </p>
        )}

        <div className="mt-5 flex items-center justify-between gap-2">
          {table ? (
            <button
              type="button"
              onClick={handleDeactivate}
              disabled={saving}
              className="text-sm text-red-600 hover:underline disabled:opacity-50"
            >
              Deaktiviraj
            </button>
          ) : (
            <span />
          )}
          <div className="flex gap-2">
            <button
              type="button"
              onClick={onClose}
              disabled={saving}
              className="rounded-lg border px-4 py-2 text-sm dark:border-gray-600 dark:text-gray-200"
            >
              Otkaži
            </button>
            <button type="submit" disabled={saving} className={primaryButtonClass}>
              {saving ? 'Čuvanje…' : 'Sačuvaj'}
            </button>
          </div>
        </div>
      </form>
    </div>
  );
}
