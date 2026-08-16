/**
 * ID Types for Ugostiteljski POS System
 *
 * All IDs use UUIDv7 for time-ordered uniqueness.
 * Branded types prevent mixing different ID types.
 */

/**
 * Symbol for branding ID types
 */
declare const brand: unique symbol;

/**
 * Base branded ID type
 */
export type BrandedId<T extends string> = string & { readonly [brand]: T };

/**
 * Creates a branded ID from a string (use with caution - only for known valid IDs)
 */
export function asId<T extends string>(id: string): BrandedId<T> {
  return id as BrandedId<T>;
}

/**
 * UUIDv7 pattern: timestamp + random bits
 * Format: 00000000-0000-7000-8000-000000000000
 */
const UUID_V7_REGEX =
  /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

/**
 * Validates if a string is a valid UUIDv7
 */
export function isValidUuidV7(id: string): boolean {
  return UUID_V7_REGEX.test(id);
}

/**
 * Extracts timestamp from UUIDv7 (milliseconds since Unix epoch)
 * Returns null if not a valid UUIDv7
 */
export function extractTimestamp(id: string): number | null {
  if (!isValidUuidV7(id)) {
    return null;
  }
  // First 48 bits are the timestamp in milliseconds
  const timestampHex = id.slice(0, 8) + id.slice(9, 13);
  return parseInt(timestampHex, 16);
}

// ============================================================================
// Domain Entity IDs
// ============================================================================

/** Tenant ID - identifies a restaurant/business tenant */
export type TenantId = BrandedId<'TenantId'>;

/** Location ID - identifies a physical location within a tenant */
export type LocationId = BrandedId<'LocationId'>;

/** User ID - identifies a user within the system */
export type UserId = BrandedId<'UserId'>;

/** Device ID - identifies a POS device */
export type DeviceId = BrandedId<'DeviceId'>;

/** Order ID - identifies an order */
export type OrderId = BrandedId<'OrderId'>;

/** Table ID - identifies a table at a location */
export type TableId = BrandedId<'TableId'>;

/** Product ID - identifies a menu item/product */
export type ProductId = BrandedId<'ProductId'>;

/** Category ID - identifies a product category */
export type CategoryId = BrandedId<'CategoryId'>;

/** Payment ID - identifies a payment transaction */
export type PaymentId = BrandedId<'PaymentId'>;

/** Customer ID - identifies a customer */
export type CustomerId = BrandedId<'CustomerId'>;

/** Reservation ID - identifies a reservation */
export type ReservationId = BrandedId<'ReservationId'>;

/** Shift ID - identifies a work shift */
export type ShiftId = BrandedId<'ShiftId'>;

/** Event ID - identifies a domain event */
export type EventId = BrandedId<'EventId'>;

/** Correlation ID - tracks a request across services */
export type CorrelationId = BrandedId<'CorrelationId'>;

/** Aggregate ID - generic aggregate identifier */
export type AggregateId = BrandedId<'AggregateId'>;
