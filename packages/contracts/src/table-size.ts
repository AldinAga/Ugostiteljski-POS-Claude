/**
 * Table sizes on the floor plan.
 *
 * `tables.settings.size` is `{ w, h }` in the admin floor-plan editor's logical canvas units
 * (1000 x 620). The defaults are today's visual size of each shape, so a table that never had a
 * size set looks exactly as it always did; a table may be made half as big as its default, up to
 * three times as big. A round table has one diameter (w === h).
 *
 * This file is the single source of these numbers. cloud-api enforces them on save, admin-web
 * draws and edits with them, pos-web scales its tables by `size / default`. They used to be
 * copied into all three, which is how three copies drift apart.
 */

export type TableShapeName = 'round' | 'square' | 'rectangle';

export interface TableSize {
  w: number;
  h: number;
}

export const TABLE_SIZE_DEFAULTS: Readonly<Record<TableShapeName, Readonly<TableSize>>> = {
  round: { w: 84, h: 84 },
  square: { w: 84, h: 84 },
  rectangle: { w: 128, h: 64 },
};

export const TABLE_SIZE_MIN_FACTOR = 0.5;
export const TABLE_SIZE_MAX_FACTOR = 3;

export function isTableShape(value: unknown): value is TableShapeName {
  return (
    typeof value === 'string' && Object.prototype.hasOwnProperty.call(TABLE_SIZE_DEFAULTS, value)
  );
}

/** True for `{ w, h }` with two finite numbers; says nothing about the bounds. */
export function isUsableSize(value: unknown): value is TableSize {
  const s = value as Partial<TableSize> | null | undefined;
  return (
    typeof s === 'object' &&
    s !== null &&
    typeof s.w === 'number' &&
    typeof s.h === 'number' &&
    Number.isFinite(s.w) &&
    Number.isFinite(s.h)
  );
}

/**
 * Allowed range for a shape. A table with no (or an unknown) shape has no default to hold the
 * size against, so it gets the widest range any shape allows.
 */
export function sizeBounds(shape?: string | null) {
  const defaults = isTableShape(shape)
    ? [TABLE_SIZE_DEFAULTS[shape]]
    : Object.values(TABLE_SIZE_DEFAULTS);
  return {
    minW: Math.min(...defaults.map((d) => d.w)) * TABLE_SIZE_MIN_FACTOR,
    maxW: Math.max(...defaults.map((d) => d.w)) * TABLE_SIZE_MAX_FACTOR,
    minH: Math.min(...defaults.map((d) => d.h)) * TABLE_SIZE_MIN_FACTOR,
    maxH: Math.max(...defaults.map((d) => d.h)) * TABLE_SIZE_MAX_FACTOR,
  };
}

/** Clamps into the shape's bounds and rounds; a round table gets one diameter (w === h). */
export function clampSize(shape: string | null | undefined, size: TableSize): TableSize {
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
