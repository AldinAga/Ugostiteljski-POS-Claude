import { useQuery } from '@tanstack/react-query';
import { apiClient } from '@/api/client';
import { setLicenceLocked } from '@/lib/licenceLock';
import type { LicenceStatus } from '@/types/licence';

export const LICENCE_STATUS_KEY = ['licence-status'] as const;

/** GET /licence/status (not in the backend yet). 403/404 are answers, not transient errors. */
export function useLicenceStatus(enabled = true) {
  return useQuery({
    queryKey: LICENCE_STATUS_KEY,
    queryFn: async () => {
      const status = await apiClient.get<LicenceStatus>('/licence/status');
      setLicenceLocked(status.state === 'EXPIRED');
      return status;
    },
    enabled,
    retry: (count, err) => {
      const status = (err as { status?: number }).status;
      return status !== 403 && status !== 404 && count < 2;
    },
  });
}
