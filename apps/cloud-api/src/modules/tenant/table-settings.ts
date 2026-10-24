import { BadRequestException } from '@nestjs/common';
import { isTableShape, isUsableSize, sizeBounds } from '@pos/contracts';

/**
 * `tables.settings` is free-form jsonb, so nothing in the schema stops a client from storing a
 * 100000-wide table or `{ w: "big" }`. pos-web and admin-web both turn `settings.size` straight
 * into CSS, so a bad value is not just ugly, it can make a table unclickable or cover the whole
 * plan. This is the one place the shape of that value is decided; the numbers themselves
 * (defaults, 0.5x to 3x) live in @pos/contracts, shared with the two front-ends.
 */

/**
 * Validates `settings.size` (when present) and returns the settings to store: the same object
 * with `size` reduced to exactly `{ w, h }`, every other key left as the client sent it. The
 * admin form spreads the table's existing settings back on save, and a validator that stripped
 * or rebuilt them would silently drop keys that future features add.
 *
 * `storedShape` is the shape already on the row. A partial update may send a size without a
 * shape, and holding that size only to the payload would let a round table be saved as 100x60.
 * The payload's shape wins when it has one (the same save changes both); otherwise the stored
 * one applies. A table with neither is a legacy shapeless table: it stays shapeless and gets
 * the widest range any shape allows, with w === h not demanded.
 */
export function validateTableSettings<T extends Record<string, unknown> | undefined>(
  settings: T,
  storedShape?: unknown
): T {
  if (!settings || !Object.prototype.hasOwnProperty.call(settings, 'size')) return settings;

  const size = settings.size as unknown;
  if (typeof size !== 'object' || size === null || Array.isArray(size)) {
    throw new BadRequestException('Veličina stola mora imati širinu i visinu.');
  }
  if (!isUsableSize(size)) {
    throw new BadRequestException('Širina i visina stola moraju biti brojevi.');
  }
  const { w, h } = size;

  const rawShape = settings.shape !== undefined ? settings.shape : storedShape;
  const shape = isTableShape(rawShape) ? rawShape : null;
  const { minW, maxW, minH, maxH } = sizeBounds(shape);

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
  return { ...settings, size: { w, h } };
}
