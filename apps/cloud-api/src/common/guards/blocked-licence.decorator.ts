import { SetMetadata } from '@nestjs/common';

export const ALLOW_BLOCKED_LICENCE_KEY = 'allowBlockedLicence';

/**
 * Owner decision (2026-12-22, "Da, ostaje"): a suspended, revoked or cancelled licence still lets
 * the till SEE, PAY and CLOSE a bill that was already open, and nothing else. This marker is the
 * smaller set of routes that makes that possible: the bill and its table, the cash shift, the
 * payment methods and the payment itself. LicenceGuard and ModuleGuard let it through for every
 * EXPIRED licence, whatever the reason (a genuine expiry too), never for NONE.
 *
 * Everything that starts new work (new orders and items, sending to the kitchen, the menu, the
 * kitchen board and its bumps) stays locked, so never put it on such a route, and never on a class.
 * Routes carrying it must also carry @AllowLapsedLicence (the blocked set is part of the expiry set).
 */
export const AllowBlockedLicence = () => SetMetadata(ALLOW_BLOCKED_LICENCE_KEY, true);
