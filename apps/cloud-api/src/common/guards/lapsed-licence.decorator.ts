import { SetMetadata } from '@nestjs/common';

export const ALLOW_LAPSED_LICENCE_KEY = 'allowLapsedLicence';

/**
 * Marks a route that only READS (or later: finishes) what was opened while the licence was valid,
 * so the kitchen and the till do not go blind when it lapses. LicenceGuard lets it through for an
 * EXPIRED licence (never for NONE) and ModuleGuard skips the licence-module tier for it. Tenant,
 * permission and tenant-toggle checks still apply in full.
 *
 * It is opt-in per route on purpose: never add it to a class, and never to a route that creates or
 * changes something (opening an order, adding items, editing the menu): that is what the hard
 * lock stops.
 */
export const AllowLapsedLicence = () => SetMetadata(ALLOW_LAPSED_LICENCE_KEY, true);
