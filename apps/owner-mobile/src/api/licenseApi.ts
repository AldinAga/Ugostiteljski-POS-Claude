import { apiClient } from './client';
import type { LicenseSummary } from '../utils/license';

/**
 * PROPOSED contract, not implemented in cloud-api yet: see docs/owner-mobile-license-backend-needs.md.
 * The tenant comes from the session; this call sends no tenant id. The screen is behind
 * config.features.license until the endpoint exists.
 */
export const licenseApi = {
  summary: () => apiClient.get<LicenseSummary>('/licence/summary'),
};
