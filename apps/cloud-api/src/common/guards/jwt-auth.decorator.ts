import { SetMetadata } from '@nestjs/common';

export const SKIP_AUTH_KEY = 'skipAuth';
export const SkipAuth = () => SetMetadata(SKIP_AUTH_KEY, true);

export const REJECT_API_KEY_KEY = 'rejectApiKey';
/** The route may be called by a signed-in person only: an automation key (mk_) gets 403. */
export const RejectApiKey = () => SetMetadata(REJECT_API_KEY_KEY, true);
