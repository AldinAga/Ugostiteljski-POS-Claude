import { TABLE_SIZE_DEFAULTS, isUsableSize, type TableSize } from '@pos/contracts';
import type { TableShape, VenueTable } from '@/types';

/**
 * The defaults, the 0.5x-3x bounds and the clamp live in @pos/contracts (shared with cloud-api,
 * which enforces them, and pos-web). Only what is specific to the editor is here.
 */

export function shapeOf(table: Pick<VenueTable, 'settings'>): TableShape {
  return table.settings?.shape ?? 'round';
}

/** The size a table is drawn at: its own `settings.size`, else the shape's default. */
export function effectiveSize(table: Pick<VenueTable, 'settings'>): TableSize {
  const stored = table.settings?.size;
  return isUsableSize(stored)
    ? { w: stored.w, h: stored.h }
    : { ...TABLE_SIZE_DEFAULTS[shapeOf(table)] };
}

/**
 * How wide (percent of canvas width) a table's name may grow before it would touch the name of
 * its nearest neighbour in the same row, or the canvas edge. Names are centred on their table,
 * so two names each at most the distance between their centres wide never overlap, and a name
 * at most twice the distance to the nearer edge stays inside the canvas.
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
  const toEdge = (Math.min(me.x, canvasW - me.x) / canvasW) * 100;
  return Math.min(room, 2 * toEdge);
}
