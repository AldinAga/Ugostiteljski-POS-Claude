import { randomBytes, randomUUID } from 'node:crypto';
import { isValidUuidV7, type BrandedId } from '@pos/contracts';

/**
 * ID generators used by the mock factories.
 *
 * Production identifiers are UUIDv7 (see `@pos/contracts`). For tests we
 * provide:
 * - `uuidv7()` — realistic, time-ordered v7 IDs (matches production shape).
 * - `FIXED_UUIDV7` / `uuidv7For(i)` — stable, readable IDs for assertions.
 * - `branded<T>(id)` — cast helper so factories return strongly-typed IDs.
 */

/**
 * Generates a freshly minted UUIDv7 with the current timestamp embedded in the
 * first 48 bits, following RFC 9562 §7.2.
 */
export function uuidv7(): string {
  const bytes = randomBytes(16);
  const timestampMs = Date.now();

  // First 48 bits = Unix timestamp in ms (big-endian).
  bytes[0] = (timestampMs / 0x10000000000) & 0xff;
  bytes[1] = (timestampMs / 0x100000000) & 0xff;
  bytes[2] = (timestampMs / 0x1000000) & 0xff;
  bytes[3] = (timestampMs / 0x10000) & 0xff;
  bytes[4] = (timestampMs / 0x100) & 0xff;
  bytes[5] = timestampMs & 0xff;

  // Version nibble (bits 48..51) = 0b0111 (v7).
  bytes[6] = (bytes[6] & 0x0f) | 0x70;
  // Variant bits (bits 64..65) = 0b10.
  bytes[8] = (bytes[8] & 0x3f) | 0x80;

  const hex = bytes.toString('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

/**
 * A well-known, valid UUIDv7 used as the default ID in factories. Replace per
 * test by passing an `id` override to the factory.
 */
export const FIXED_UUIDV7 = '019014b8-7a7c-7a8c-9a3d-9f3e2a1b8c4d';

if (!isValidUuidV7(FIXED_UUIDV7)) {
  // Fail fast at import time if the constant ever drifts out of v7 shape.
  throw new Error('FIXED_UUIDV7 is not a valid UUIDv7');
}

/**
 * Derives a stable UUIDv7 from an integer index. Different indices yield
 * different IDs while staying deterministic across runs (useful for
 * parameterised tests and snapshot stability).
 */
export function uuidv7For(index: number): string {
  const seed = index.toString().padStart(12, '0').slice(-12);
  const id = `${FIXED_UUIDV7.slice(0, 24)}${seed}${FIXED_UUIDV7.slice(36)}`;
  return isValidUuidV7(id) ? id : FIXED_UUIDV7;
}

/**
 * Casts a plain UUID string into a branded domain ID. Use only in tests where
 * the value is known to be a valid UUID of the right kind.
 */
export function branded<T extends string>(id: string): BrandedId<T> {
  return id as BrandedId<T>;
}

/**
 * Returns `count` random v4 UUIDs. Cheaper than v7 when tests only need
 * format-valid unique strings.
 */
export function uuidv4Batch(count: number): string[] {
  return Array.from({ length: count }, () => randomUUID());
}
