import { SetMetadata } from '@nestjs/common';

/**
 * Decorator to skip the global TenancyGuard for specific routes or controllers.
 *
 * Usage:
 * - @SkipTenancy() on controller (applies to all routes)
 * - @SkipTenancy() on individual handler
 */
export const SKIP_TENANCY_KEY = 'skipTenancy';
export const SkipTenancy = () => SetMetadata(SKIP_TENANCY_KEY, true);

/**
 * Decorator to mark a parameter as the tenantId source (for documentation).
 * Not used by guard but useful for Swagger.
 */
export const TENANT_ID_KEY = 'tenantId';
export const TenantId = () => SetMetadata(TENANT_ID_KEY, true);
