import { SetMetadata } from '@nestjs/common';

export const ALLOW_STORNO_LICENCE_KEY = 'allowStornoLicence';

/**
 * Owner decision (2026-12-28, "Da, dozvoli storno"): a restaurant whose licence has EXPIRED or is
 * SUSPENDED may still cancel (storno) a wrong fiscal receipt it already issued. A wrong receipt is
 * a tax problem for the restaurant, not new business, so the two routes that let the till do it
 * stay open: the supervisor's PIN approval and the employee statement the gateway checks offline.
 * Permissions are unchanged (pos.payments.refund still decides who). REVOKED and CANCELLED stay
 * fully locked, and so does everything else; never put this on a route that starts new work.
 */
export const AllowStornoLicence = () => SetMetadata(ALLOW_STORNO_LICENCE_KEY, true);

/** The licence reasons for which the storno marker opens a route. */
export const STORNO_ALLOWED_REASONS: ReadonlySet<string> = new Set(['expired', 'suspended']);
