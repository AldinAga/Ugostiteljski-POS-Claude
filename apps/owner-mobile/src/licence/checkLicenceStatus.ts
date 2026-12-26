import { licenseApi } from '../api/licenseApi';

/**
 * One GET /licence/status. The API client reads the answer (api/client.ts handleResponseSuccess):
 * VALID or GRACE lifts the lock, EXPIRED eases or sets it. A failed check changes nothing.
 */
export const checkLicenceStatus = (): Promise<unknown> =>
  licenseApi.status().catch(() => undefined);
