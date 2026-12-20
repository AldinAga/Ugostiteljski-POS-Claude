import { apiClient } from './client';
import type { LicenseStatus } from '../utils/license';

/**
 * GET /licence/status, the contract agreed with the backend chat and used by admin-web
 * (apps/admin-web/types/licence.ts). Not in cloud-api yet, so the screen is behind
 * config.features.license. The tenant comes from the session; no tenant id is sent.
 * The route must answer under a hard lock too; this client only signs out on 401, so a
 * 402/403 from other routes never hides this screen.
 */
export const licenseApi = {
  status: () => apiClient.get<LicenseStatus>('/licence/status'),
};
