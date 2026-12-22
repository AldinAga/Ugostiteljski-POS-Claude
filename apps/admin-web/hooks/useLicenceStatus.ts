import { useEffect } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { apiClient } from '@/api/client';
import { useAuthStore } from '@/stores/auth-store';
import {
  addFullBlockHandler,
  addLicenceRefusedHandler,
  isLicenceLocked,
  setLicenceLockLevel,
} from '@/lib/licenceLock';
import type { LicenceStatus } from '@/types/licence';

export const LICENCE_STATUS_KEY = ['licence-status'] as const;

export const LOCKED_REFETCH_MS = 60_000;

/** GET /licence/status (not in the backend yet). 403/404 are answers, not transient errors. */
export function useLicenceStatus(enabled = true) {
  const tenantId = useAuthStore((s) => s.user?.tenantId) ?? null;
  const qc = useQueryClient();
  // Entering a full block drops every cached answer except the licence status itself.
  useEffect(
    () =>
      addFullBlockHandler(() =>
        qc.removeQueries({ predicate: (q) => q.queryKey[0] !== LICENCE_STATUS_KEY[0] })
      ),
    [qc]
  );
  useEffect(
    () =>
      addLicenceRefusedHandler(() => void qc.invalidateQueries({ queryKey: LICENCE_STATUS_KEY })),
    [qc]
  );
  return useQuery({
    queryKey: [...LICENCE_STATUS_KEY, tenantId],
    queryFn: async () => {
      const status = await apiClient.get<LicenceStatus>('/licence/status');
      // Only VALID and GRACE release the lock. A real expiry (reason 'expired') keeps reading;
      // NONE and every other EXPIRED reason (or none) is a full block, as the server's 402 says.
      setLicenceLockLevel(
        status.state === 'VALID' || status.state === 'GRACE'
          ? 'none'
          : status.state === 'EXPIRED' && status.reason === 'expired'
            ? 'writes'
            : 'full'
      );
      return status;
    },
    enabled,
    // While locked, keep looking for a renewal without a reload.
    refetchInterval: () => (isLicenceLocked() ? LOCKED_REFETCH_MS : false),
    refetchOnWindowFocus: () => isLicenceLocked(),
    retry: (count, err) => {
      const status = (err as { status?: number }).status;
      return status !== 403 && status !== 404 && count < 2;
    },
  });
}
