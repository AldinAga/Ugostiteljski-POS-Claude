import { SetMetadata } from '@nestjs/common';

export const SKIP_AUTH_KEY = 'skipAuth';
export const SkipAuth = () => SetMetadata(SKIP_AUTH_KEY, true);

export const REJECT_API_KEY_KEY = 'rejectApiKey';
/** The route may be called by a signed-in person only: an automation key (mk_) gets 403. */
export const RejectApiKey = () => SetMetadata(REJECT_API_KEY_KEY, true);

export const ALLOW_API_KEY_KEY = 'allowApiKey';
/**
 * An automation key (mk_) may call this route even though it changes data. Closed by default: a
 * POST/PUT/PATCH/DELETE without this marker is refused for a key, so a route added tomorrow is
 * unreachable for automation until someone decides otherwise. The list is pinned in
 * api-key-route-policy.spec.ts. @RejectApiKey on a method wins over a class-level @AllowApiKey.
 */
export const AllowApiKey = () => SetMetadata(ALLOW_API_KEY_KEY, true);
