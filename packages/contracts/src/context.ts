/**
 * Tenant and Location Context
 *
 * Provides context for multi-tenant operations.
 * Every request must have a tenant context; location is optional but required for most operations.
 */

import { TenantId, LocationId, UserId, DeviceId } from './id-types';

/**
 * Full tenant context - required for most operations
 */
export interface TenantContext {
  readonly tenant_id: TenantId;
  readonly user_id: UserId | null;
  readonly device_id: DeviceId | null;
  readonly correlation_id: string;
}

/**
 * Location context - required for location-specific operations
 */
export interface LocationContext extends TenantContext {
  readonly location_id: LocationId;
}

/**
 * Creates a tenant context
 */
export function createTenantContext(params: {
  tenant_id: TenantId;
  user_id?: UserId | null;
  device_id?: DeviceId | null;
  correlation_id: string;
}): TenantContext {
  return Object.freeze({
    tenant_id: params.tenant_id,
    user_id: params.user_id ?? null,
    device_id: params.device_id ?? null,
    correlation_id: params.correlation_id,
  });
}

/**
 * Creates a location context from tenant context
 */
export function createLocationContext(
  tenantContext: TenantContext,
  locationId: LocationId
): LocationContext {
  return Object.freeze({
    ...tenantContext,
    location_id: locationId,
  });
}

/**
 * Type guard for location context
 */
export function hasLocation(context: TenantContext): context is LocationContext {
  return 'location_id' in context && context.location_id !== undefined;
}

/**
 * Ensures context has location, throws otherwise
 */
export function requireLocation(context: TenantContext): LocationContext {
  if (!hasLocation(context)) {
    throw new Error('Location context required for this operation');
  }
  return context;
}
