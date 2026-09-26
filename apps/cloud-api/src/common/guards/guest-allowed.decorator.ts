import { SetMetadata } from '@nestjs/common';

export const GUEST_ALLOWED_KEY = 'guestAllowed';

/**
 * Opts a route into accepting a QR-guest session token (one carrying the
 * `guestTableId` claim, minted by GuestService.redeemTableToken). Every other
 * authenticated route refuses such a token in GuestTokenGuard.
 *
 * Put it only on routes the guest-web app actually calls. The QR guest is a
 * real employee of the tenant, so without this marker its token would pass
 * every route that lacks @RequirePermission. guest-allowed-routes.spec.ts pins
 * the exact set and fails when it drifts in either direction.
 */
export const GuestAllowed = () => SetMetadata(GUEST_ALLOWED_KEY, true);
