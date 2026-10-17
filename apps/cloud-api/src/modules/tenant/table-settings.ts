import { BadRequestException } from '@nestjs/common';

/**
 * `tables.settings` is free-form jsonb, so nothing in the schema stops a client from storing a
 * 100000-wide table or `{ w: "big" }`. pos-web and admin-web both turn `settings.size` straight
 * into CSS, so a bad value is not just ugly, it can make a table unclickable or cover the whole
 * plan. This is the one place the shape of that value is decided.
 *
 * Sizes are in the admin floor-plan editor's logical canvas units (1000 x 620). The defaults
 * below are today's visual sizes per shape, so a table without `settings.size` looks exactly
 * as it always did. pos-web and admin-web keep a copy of these numbers (they cannot import from
 * cloud-api); change all three together.
 */
export const TABLE_SIZE_DEFAULTS = {
  round: { w: 84, h: 84 },
  square: { w: 84, h: 84 },
  rectangle: { w: 128, h: 64 },
} as const;

export type TableShapeName = keyof typeof TABLE_SIZE_DEFAULTS;

/** A table may be made half as big as its shape's default, up to three times as big. */
export const TABLE_SIZE_MIN_FACTOR = 0.5;
export const TABLE_SIZE_MAX_FACTOR = 3;

function isShape(value: unknown): value is TableShapeName {
  return (
    typeof value === 'string' && Object.prototype.hasOwnProperty.call(TABLE_SIZE_DEFAULTS, value)
  );
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value);
}

/**
 * Validates `settings.size` (when present) and returns the settings object unchanged.
 *
 * Every other key is left exactly as the client sent it: the admin form spreads the table's
 * existing settings back on save, and a validator that stripped or rebuilt them would silently
 * drop keys that future features add.
 *
 * When `settings.shape` is absent the table has no shape to hold the size against (pos-web
 * guesses one from capacity), so the widest range any shape allows applies and w === h is not
 * demanded; with a known shape the bounds are that shape's own, and a round table must have a
 * single diameter.
 */
export function validateTableSettings<T extends Record<string, unknown> | undefined>(
  settings: T
): T {
  if (!settings || !Object.prototype.hasOwnProperty.call(settings, 'size')) return settings;

  const size = settings.size as unknown;
  if (typeof size !== 'object' || size === null || Array.isArray(size)) {
    throw new BadRequestException('Veličina stola mora imati širinu i visinu.');
  }
  const { w, h } = size as { w?: unknown; h?: unknown };
  if (!isFiniteNumber(w) || !isFiniteNumber(h)) {
    throw new BadRequestException('Širina i visina stola moraju biti brojevi.');
  }

  const shape = isShape(settings.shape) ? settings.shape : null;
  const defaults = shape ? [TABLE_SIZE_DEFAULTS[shape]] : Object.values(TABLE_SIZE_DEFAULTS);
  const minW = Math.min(...defaults.map((d) => d.w)) * TABLE_SIZE_MIN_FACTOR;
  const maxW = Math.max(...defaults.map((d) => d.w)) * TABLE_SIZE_MAX_FACTOR;
  const minH = Math.min(...defaults.map((d) => d.h)) * TABLE_SIZE_MIN_FACTOR;
  const maxH = Math.max(...defaults.map((d) => d.h)) * TABLE_SIZE_MAX_FACTOR;

  if (w < minW || w > maxW || h < minH || h > maxH) {
    throw new BadRequestException(
      `Veličina stola je van dozvoljenog opsega (širina ${minW}-${maxW}, visina ${minH}-${maxH}).`
    );
  }
  if (shape === 'round' && w !== h) {
    throw new BadRequestException(
      'Okrugli sto ima samo jedan prečnik: širina i visina moraju biti jednake.'
    );
  }
  return settings;
}
