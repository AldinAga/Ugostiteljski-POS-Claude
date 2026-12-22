import { useEffect } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { apiClient } from '@/api/client';
import { useAuthStore } from '@/stores/auth-store';
import { setLicenceLocked, setLicenceRefusedHandler } from '@/lib/licenceLock';
import type { LicenceStatus } from '@/types/licence';

export const LICENCE_STATUS_KEY = ['licence-status'] as const;

/** GET /licence/status (not in the backend yet). 403/404 are answers, not transient errors. */
export function useLicenceStatus(enabled = true) {
  const tenantId = useAuthStore((s) => s.user?.tenantId) ?? null;
  const qc = useQueryClient();
  useEffect(() => {
    const h = () => void qc.invalidateQueries({ queryKey: LICENCE_STATUS_KEY });
    setLicenceRefusedHandler(h);
    return () => setLicenceRefusedHandler(null);
  }, [qc]);
  return useQuery({
    queryKey: [...LICENCE_STATUS_KEY, tenantId],
    queryFn: async () => {
      try {
        const status = await apiClient.get<LicenceStatus>('/licence/status');
        setLicenceLocked(status.state === 'EXPIRED');
        return status;
      } catch (err) {
        setLicenceLocked(false); // no answer is not "expired"
        throw err;
      }
    },
    enabled,
    retry: (count, err) => {
      const status = (err as { status?: number }).status;
      return status !== 403 && status !== 404 && count < 2;
    },
  });
}
