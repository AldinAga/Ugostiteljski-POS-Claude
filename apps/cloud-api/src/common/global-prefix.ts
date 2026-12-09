import { RequestMethod } from '@nestjs/common';

export const GLOBAL_PREFIX = 'api/v1';

// Shared by main.ts and the e2e test so the test cannot drift from production routing.
// The gateway builds its update URLs as `{origin}/updates/...` (ADR-0021), with no /api/v1.
export const GLOBAL_PREFIX_OPTIONS = {
  exclude: [{ path: 'updates/(.*)', method: RequestMethod.GET }],
};
