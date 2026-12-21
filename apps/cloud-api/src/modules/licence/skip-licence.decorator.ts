import { SetMetadata } from '@nestjs/common';

/**
 * Exempts a route from LicenceGuard's hard lock while keeping authentication and tenancy.
 *
 * @SkipAuth() is not an option for this: it also switches off JwtAuthGuard, so the route would
 * have no tenant. Use this only for routes that must explain a lapsed licence (GET /licence/status).
 * Do not combine it with @RequireModule(): an expired licence carries no modules.
 */
export const SKIP_LICENCE_KEY = 'skipLicence';
export const SkipLicence = () => SetMetadata(SKIP_LICENCE_KEY, true);
