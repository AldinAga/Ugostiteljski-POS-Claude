import { apiClient } from './client';
import type { LicenseStatus } from '../utils/license';

/**
 * GET /licence/status (cloud-api LicenceStatusController, @SkipLicence so it answers under a
 * hard lock too). Body: { state: VALID | GRACE | EXPIRED | NONE, currentPeriodEnd, graceUntil,
 * modules, limits, usage: { locations, devices, users } }. There is no separate suspended state:
 * anything but an active parent verdict arrives as EXPIRED. The screen stays behind
 * config.features.license. The tenant comes from the session; no tenant id is sent.
 * This client only signs out on 401, so a 402/403 from other routes never hides this screen.
 */
export const licenseApi = {
  status: async () => {
    const body = await apiClient.get<LicenseStatus | null | ''>('/licence/status');
    // An empty body is not a licence: failing here keeps it out of the snapshot cache.
    if (!body || typeof body !== 'object') throw new Error('Prazan odgovor o licenci.');
    return body;
  },
};
