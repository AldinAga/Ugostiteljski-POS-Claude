import type { TableShape, VenueTable } from '@/types';

/**
 * Table sizes live in `tables.settings.size` as `{ w, h }` in the floor-plan editor's logical
 * canvas units (CANVAS_W x CANVAS_H on the tables page). The defaults are today's visual sizes
 * per shape, so a table that never had a size set looks exactly as it always did.
 *
 * Same numbers as cloud-api's `table-settings.ts` (which enforces them on save) and pos-web's
 * `FloorPlan.tsx` -- none of the three can import from another, so change them together.
 */
export const DEFAULT_TABLE_SIZE: Record<TableShape, { w: number; h: number }> = {
  round: { w: 84, h: 84 },
  square: { w: 84, h: 84 },
  rectangle: { w: 128, h: 64 },
};

/** A table may be half as big as its shape's default, up to three times as big. */
export const MIN_SIZE_FACTOR = 0.5;
export const MAX_SIZE_FACTOR = 3;

export interface TableSize {
  w: number;
  h: number;
}

export function sizeBounds(shape: TableShape) {
  const d = DEFAULT_TABLE_SIZE[shape];
  return {
    minW: d.w * MIN_SIZE_FACTOR,
    maxW: d.w * MAX_SIZE_FACTOR,
    minH: d.h * MIN_SIZE_FACTOR,
    maxH: d.h * MAX_SIZE_FACTOR,
  };
}

function isUsable(size: unknown): size is TableSize {
  const s = size as Partial<TableSize> | undefined;
  return (
    typeof s?.w === 'number' &&
    typeof s?.h === 'number' &&
    Number.isFinite(s.w) &&
    Number.isFinite(s.h)
  );
}

export function shapeOf(table: Pick<VenueTable, 'settings'>): TableShape {
  return table.settings?.shape ?? 'round';
}

/** The size a table is drawn at: its own `settings.size`, else the shape's default. */
export function effectiveSize(table: Pick<VenueTable, 'settings'>): TableSize {
  const shape = shapeOf(table);
  const stored = table.settings?.size;
  return isUsable(stored) ? { w: stored.w, h: stored.h } : { ...DEFAULT_TABLE_SIZE[shape] };
}

/** Clamps into the shape's bounds; a round table gets one diameter (w === h). */
export function clampSize(shape: TableShape, size: TableSize): TableSize {
  const b = sizeBounds(shape);
  const clamp = (v: number, min: number, max: number) => Math.min(max, Math.max(min, v));
  if (shape === 'round') {
    const d = Math.round(clamp(Math.max(size.w, size.h), b.minW, b.maxW));
    return { w: d, h: d };
  }
  return {
    w: Math.round(clamp(size.w, b.minW, b.maxW)),
    h: Math.round(clamp(size.h, b.minH, b.maxH)),
  };
}

/**
 * How wide (percent of canvas width) a table's name may grow before it would touch the name of
 * its nearest neighbour in the same row. Names are centred on their table, so two names each at
 * most the distance between their centres wide never overlap.
 */
export function labelRoomPercent(
  me: { id: string; x: number; y: number },
  all: { id: string; x: number; y: number }[],
  canvasW: number,
  rowBand: number
): number {
  let room = 40;
  for (const other of all) {
    if (other.id === me.id || Math.abs(other.y - me.y) >= rowBand) continue;
    room = Math.min(room, (Math.abs(other.x - me.x) / canvasW) * 100 * 0.95);
  }
  return room;
}
